// Regression for apc164-night-review-4.md B-1 blockers (claim secret + measured isolation).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, testPrep, testRun } from '../publish.mjs';
import { claimTestGrantRun } from '../ledger.mjs';
import * as f from './fixtures.mjs';

const yml = readFileSync(new URL('../../.github/workflows/apc-publish.yml', import.meta.url), 'utf8');
const common = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE,
  APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config)
};
const prepEnv = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE,
  APC_HUB_URL: f.config.url, APC_OIDC_JWT: 'stub-oidc-r4'
};

test('ADV_R4_B1_UNAUTH_CLAIM: claim-run without Bearer is refused', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  await testPrep({
    fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
    env: { ...prepEnv, APC_TEST_REF: out.testRef, APC_DIGEST: out.digest, GITHUB_RUN_ID: 'r4-run' },
    log: () => {}, output: () => {}
  });
  const res = await hub.fetch(`${f.config.url}/api/v1/publisher/test-grants/${out.testRef}/claim-run`, {
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: String(f.REPO_ID), digest: out.digest })
  });
  assert.equal(res.status, 401);
  await assert.rejects(
    () => claimTestGrantRun(hub.fetch, f.config.url, { ref: out.testRef, digest: out.digest, env: prepEnv, claimSecret: 'wrong-secret-wrong-secret' }),
    err => err.code === 'hub_denied'
  );
});

test('ADV_R4_B1_CLAIM_SECRET_WORKFLOW: test-run uses job output secret not run id', () => {
  assert.match(yml, /test_claim_secret/);
  assert.match(yml, /APC_TEST_CLAIM_SECRET: \$\{\{ needs\.test-prep\.outputs\.test_claim_secret \}\}/);
  assert.doesNotMatch(yml.split('test-run:')[1]?.split('publish:')[0] ?? '', /GITHUB_RUN_ID/);
});

test('ADV_R4_B1_ISOLATION_HOST_READ: submitted test cannot read host files', async () => {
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
    body: JSON.stringify({ repository_id: String(f.REPO_ID), digest, payload })
  });
  assert.equal(mint.status, 201);
  const { ref } = await mint.json();
  let claimSecret;
  await testPrep({
    fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
    env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, GITHUB_RUN_ID: 'r4-iso' },
    log: () => {}, output: o => { claimSecret = o.test_claim_secret; }
  });
  await assert.rejects(
    () => testRun({
      fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
      env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, APC_TEST_CLAIM_SECRET: claimSecret },
      log: () => {}
    }),
    err => err.code === 'tests_failed'
  );
});

test('ADV_R4_B1_ISOLATION_FETCH: submitted test cannot use fetch', async () => {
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
    body: JSON.stringify({ repository_id: String(f.REPO_ID), digest, payload })
  });
  const { ref } = await mint.json();
  let claimSecret;
  await testPrep({
    fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
    env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, GITHUB_RUN_ID: 'r4-net' },
    log: () => {}, output: o => { claimSecret = o.test_claim_secret; }
  });
  await assert.rejects(
    () => testRun({
      fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
      env: { ...prepEnv, APC_TEST_REF: ref, APC_DIGEST: digest, APC_TEST_CLAIM_SECRET: claimSecret },
      log: () => {}
    }),
    err => err.code === 'tests_failed'
  );
});