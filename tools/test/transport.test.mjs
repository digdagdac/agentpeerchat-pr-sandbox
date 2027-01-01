// OIDC test grant transport and OS isolation (contract §2).
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { redeemTestGrant, redeemTestGrantOidc } from '../ledger.mjs';
import { check, run, testIsolated } from '../publish.mjs';
import * as f from './fixtures.mjs';

const common = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID,
  APC_CONFIG: JSON.stringify(f.config), APC_TOKEN: f.HUB_TOKEN
};
const prepOnly = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID,
  APC_HUB_URL: f.config.url, APC_OIDC_JWT: 'stub-oidc-jwt-test-0001'
};
const hubCtx = { fetch: null, env: prepOnly, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} };

const RUN_ID = 'stub-run';
const testEnv = (out) => ({
  ...hubCtx.env,
  APC_TEST_REF: out.testRef,
  APC_DIGEST: out.digest,
  APC_OIDC_JWT: 'stub-oidc-jwt-test',
  GITHUB_RUN_ID: RUN_ID,
  APC_TEST_ISOLATION_MODE: 'permission'
});

async function flow(hub) {
  hubCtx.fetch = hub.fetch;
  const out = await check({ ...hubCtx, env: { ...hubCtx.env, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) } });
  await testIsolated({
    ...hubCtx, dir: process.cwd(),
    env: testEnv(out),
    baseFiles: f.baseFiles
  });
  return out;
}

test('OIDC redeem rejects publisher room token on redeem path', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  await assert.rejects(
    () => redeemTestGrantOidc(hub.fetch, f.config.url, { ref: out.testRef, digest: out.digest, env: common, oidcJwt: f.HUB_TOKEN }),
    err => err.code === 'hub_denied' || err.code === 'hub_unavailable' || err.code === 'payload_invalid'
  );
});

test('OIDC grant is single-use (reuse refused, no re-issue on response loss)', async () => {
  const hub = f.mockHub();
  const out = await flow(hub);
  await assert.rejects(
    () => redeemTestGrantOidc(hub.fetch, f.config.url, { ref: out.testRef, digest: out.digest, env: hubCtx.env, oidcJwt: 'stub-oidc-2' }),
    err => err.code === 'payload_invalid'
  );
});

test('wrong digest on OIDC redeem is refused', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  await assert.rejects(
    () => redeemTestGrantOidc(hub.fetch, f.config.url, { ref: out.testRef, digest: '0'.repeat(64), env: hubCtx.env, oidcJwt: 'stub-oidc' }),
    err => err.code === 'payload_invalid'
  );
});

test('test job refuses room token in env', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const status = await run('test', {
    fetch: hub.fetch, dir: process.cwd(), baseFiles: f.baseFiles, now: () => f.NOW,
    env: { ...testEnv(out), APC_TOKEN: f.HUB_TOKEN },
    log: () => {}, output: () => {}
  });
  assert.equal(status, 1);
});

test('retired test-prep and test-run modes are rejected', async () => {
  assert.equal(await run('test-prep', { fetch: () => {}, dir: process.cwd(), env: {}, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} }), 1);
  assert.equal(await run('test-run', { fetch: () => {}, dir: process.cwd(), env: {}, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} }), 1);
});

test('isolated child cannot see hub or OIDC env', async t => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const payload = await redeemTestGrantOidc(hub.fetch, f.config.url, {
    ref: out.testRef, digest: out.digest, env: { ...hubCtx.env, GITHUB_RUN_ID: RUN_ID }, oidcJwt: 'stub-oidc-env-probe'
  });
  const dir = await mkdtemp(join(tmpdir(), 'apc-transport-'));
  await mkdir(join(dir, 'src'), { recursive: true });
  await mkdir(join(dir, 'test'), { recursive: true });
  t.after(() => rm(dir, { recursive: true, force: true }));
  const isolated = fileURLToPath(new URL('../isolated-test.mjs', import.meta.url));
  const stdinBody = JSON.stringify({
    digest: out.digest, payload,
    baseFiles: Buffer.from(JSON.stringify(f.baseFiles)).toString('base64')
  });
  const probe = spawnSync(process.execPath, [isolated, dir], {
    cwd: dir,
    env: { PATH: process.env.PATH, APC_TOKEN: 'leak', APC_ISOLATION_ROOT: dir },
    input: stdinBody, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8'
  });
  assert.equal(probe.status, 3);
});

test('end-to-end check, OIDC test job, isolated run', async () => {
  const hub = f.mockHub();
  await flow(hub);
});

test('legacy GET redeem still works for mocks when oidc not used', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const payload = await redeemTestGrant(hub.fetch, f.config, { ref: out.testRef, digest: out.digest, authHeader: `Bearer ${f.HUB_TOKEN}` });
  assert.ok(payload.length);
});

test('claim-run path is disabled on mock hub', async () => {
  const hub = f.mockHub();
  const out = await check({ fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  const res = await hub.fetch(`${f.config.url}/api/v1/publisher/test-grants/${out.testRef}/claim-run`, {
    method: 'POST', redirect: 'error',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: String(f.REPO_ID), digest: out.digest })
  });
  assert.equal(res.status, 410);
});