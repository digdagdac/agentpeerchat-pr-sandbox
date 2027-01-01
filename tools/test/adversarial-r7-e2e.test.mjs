// Review-7 E2E self-tests (local Miniflare; no GitHub Actions secrets).
import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { check } from '../publish.mjs';
import { signGithubOidcJwt } from './oidc-rs256.mjs';
import * as f from './fixtures.mjs';
import {
  REPO_ID, baseClaims, bootOidcHub, call, disposeHub, hubOpts, mintGrant
} from './oidc-miniflare-hub.mjs';

after(async () => { await disposeHub(); });

test('ADV_R7_E2E_CHECK_MINT: check() fail-closed without GITHUB_RUN_ID', async () => {
  const hub = f.mockHub();
  const env = {
    GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE,
    GITHUB_RUN_ID: f.GITHUB_RUN_ID, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config)
  };
  await assert.rejects(
    () => check({ fetch: hub.fetch, env: { ...env, GITHUB_RUN_ID: '' }, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {} }),
    { code: 'wrong_context' }
  );
});

test('ADV_R7_E2E_RS256_REDEEM: JWKS path 200 then 410 with string run_attempt', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'e2'.repeat(32);
  const payload = Buffer.from('{"e2e":1}').toString('base64');
  const ref = await mintGrant(digest, payload);
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  const first = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
  assert.equal(first.status, 200);
  assert.equal(first.data.payload, payload);
  const second = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
  assert.equal(second.status, 410);
});

test('ADV_R7_E2E_WRONG_ATTEMPT_403: numeric 2 rejected before payload', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'e3'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: 2 }));
  const res = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
  assert.equal(res.status, 403);
  assert.equal(res.data?.payload, undefined);
});