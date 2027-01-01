// In-runner synthetic grant redeem with github-jwks-verify (mock JWKS; no operational hub).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { clearJwksCacheForTests } from '../soak/github-jwks-verify.mjs';
import { mintSyntheticGrant, redeemSyntheticGrant, resetSyntheticGrants } from '../soak/synthetic-grant-memory.mjs';
import { digest, payload, repositoryId } from '../soak/synthetic-payload.mjs';
import { createOidcTestKeyPair, mockGithubOidcJwksFetch, signGithubOidcJwt } from './oidc-rs256.mjs';

const WORKFLOW = 'digdagdac/agentpeerchat-pr-sandbox/.github/workflows/apc-synthetic-oidc-docker-soak.yml@refs/heads/main';
const BASE = 'a'.repeat(40);
let keyPair;
let publicJwk;
let restoreFetch;

before(async () => {
  ({ keyPair, publicJwk } = await createOidcTestKeyPair());
  restoreFetch = globalThis.fetch;
  globalThis.fetch = mockGithubOidcJwksFetch(publicJwk);
  clearJwksCacheForTests();
});

after(() => {
  globalThis.fetch = restoreFetch;
  clearJwksCacheForTests();
});

function baseClaims(over = {}) {
  return {
    aud: 'apc-publisher-test',
    repository_id: repositoryId,
    ref: 'refs/heads/main',
    workflow_ref: WORKFLOW,
    job_workflow_ref: WORKFLOW,
    sha: BASE,
    job_workflow_sha: BASE,
    run_id: '9001',
    run_attempt: 1,
    exp: Math.floor(Date.now() / 1000) + 600,
    nbf: Math.floor(Date.now() / 1000) - 10,
    ...over
  };
}

const verifyBase = {
  aud: 'apc-publisher-test',
  repositoryId,
  approvedWorkflow: WORKFLOW,
  binding: { base_sha: BASE, bound_run_id: '9001' },
  refAllow: 'refs/heads/main'
};

test('SOAK_SYN_REDEEM_200_410: runner-memory grant lifecycle', async () => {
  resetSyntheticGrants();
  const ref = 'ref-soak-1';
  mintSyntheticGrant({ ref, digest, payload, binding: verifyBase.binding });
  const jwt = await signGithubOidcJwt(keyPair, baseClaims());
  assert.equal(await redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase }), 200);
  assert.equal(await redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase }), 410);
});

test('SOAK_SYN_REDEEM_403: aud workflow sha attempt', async () => {
  resetSyntheticGrants();
  const jwt = await signGithubOidcJwt(keyPair, baseClaims());
  for (const [name, verifyOpts] of [
    ['aud', { ...verifyBase, aud: 'wrong-aud' }],
    ['workflow', { ...verifyBase, approvedWorkflow: 'evil/wf@refs/heads/main' }],
    ['sha', { ...verifyBase, binding: { ...verifyBase.binding, base_sha: 'b'.repeat(40) } }]
  ]) {
    const ref = `ref-${name}`;
    const binding = verifyOpts.binding ?? verifyBase.binding;
    mintSyntheticGrant({ ref, digest, payload, binding });
    assert.equal(await redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: { ...verifyBase, ...verifyOpts, binding } }), 403, name);
  }
  const jwtBadAttempt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: 2 }));
  const refA = 'ref-attempt';
  mintSyntheticGrant({ ref: refA, digest, payload, binding: verifyBase.binding });
  assert.equal(await redeemSyntheticGrant({ ref: refA, digest, jwt: jwtBadAttempt, verifyOpts: verifyBase }), 403);
});

test('SOAK_RUN_MJS_NO_HUB: soak entrypoint does not reference operational hub URL', () => {
  const src = readFileSync(new URL('../soak/run.mjs', import.meta.url), 'utf8');
  for (const needle of ['APC_HUB_URL', 'APC_CONFIG', 'hub_redeem_http', 'mint-synthetic-grant', 'hubUrl']) {
    assert.doesNotMatch(src, new RegExp(needle));
  }
  assert.match(src, /synthetic_redeem_http/);
  assert.match(src, /docker_bad_submission_tests_failed/);
  assert.match(src, /docker_network_blocked/);
});