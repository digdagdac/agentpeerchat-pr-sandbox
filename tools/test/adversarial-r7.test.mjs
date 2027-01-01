// Review-7 local self-test: Miniflare + RS256 mock JWKS (replaces remote hub redeem soak).
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { after, test } from 'node:test';
import { signGithubOidcJwt } from './oidc-rs256.mjs';
import {
  BASE_SHA, REPO_ID, SUB_ID, TASK_ID, WORKFLOW, baseClaims, bootOidcHub, call, disposeHub, hubOpts, mintGrant, seedGrantTask
} from './oidc-miniflare-hub.mjs';

after(async () => { await disposeHub(); });

test('ADV_R7_DOCKER_ARGS: isolation spawnDockerNone uses required flags', () => {
  const src = readFileSync(fileURLToPath(new URL('../isolation.mjs', import.meta.url)), 'utf8');
  for (const needle of ['--network', 'none', '--read-only', '--tmpfs', '/work', 'uid=1000', 'mode=0777', '--user', 'node', '--cap-drop', 'ALL', '/opt/apc/tools:ro', 'isolated-test.mjs', '20-bookworm-slim@sha256:']) {
    assert.match(src, new RegExp(needle.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  }
});

test('ADV_R7_MINT_4FIELDS: missing binding fields return 400', hubOpts, async () => {
  await bootOidcHub();
  const base = { repository_id: REPO_ID, digest: 'a1'.repeat(32), payload: Buffer.from('{}').toString('base64') };
  const fields = ['task_id', 'submission_id', 'base_sha', 'bound_run_id'];
  for (const drop of fields) {
    const body = { ...base, task_id: TASK_ID, submission_id: SUB_ID, base_sha: BASE_SHA, bound_run_id: '42' };
    delete body[drop];
    const res = await call('/publisher/test-grants', { method: 'POST', actor: 'publisher', body });
    assert.equal(res.status, 400, drop);
  }
});

test('ADV_R7_RUN_ATTEMPT: string and numeric 1 redeem 200; bad attempts 403', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  for (const attempt of ['1', 1]) {
    const digest = `b${String(attempt)}`.repeat(32).slice(0, 64);
    const payload = Buffer.from(JSON.stringify({ attempt })).toString('base64');
    const ref = await mintGrant(digest, payload);
    const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: attempt }));
    const ok = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  }
  const badAttempts = ['2', '0', '', '1.0', ' 1 ', 2, 0, true, null];
  const digest = 'c2'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  for (const run_attempt of badAttempts) {
    const claims = baseClaims();
    if (run_attempt === null) delete claims.run_attempt;
    else claims.run_attempt = run_attempt;
    const jwt = await signGithubOidcJwt(keyPair, claims);
    const res = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
    assert.equal(res.status, 403, String(run_attempt));
    assert.equal(res.data?.payload, undefined);
  }
});

test('ADV_R7_REDEEM_LIFECYCLE: 200 then retry 410', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'd3'.repeat(32);
  const payload = Buffer.from('{"lifecycle":1}').toString('base64');
  const ref = await mintGrant(digest, payload);
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  assert.equal((await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } })).status, 200);
  assert.equal((await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } })).status, 410);
});

test('ADV_R7_OIDC_CLAIMS_403: workflow sha run_id mismatches', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'e4'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  const cases = [
    { workflow_ref: 'evil/repo/.github/workflows/x.yml@refs/heads/main' },
    { job_workflow_ref: 'evil/repo/.github/workflows/x.yml@refs/heads/main' },
    { sha: 'b'.repeat(40) },
    { job_workflow_sha: 'b'.repeat(40) },
    { run_id: '999' }
  ];
  for (const over of cases) {
    const jwt = await signGithubOidcJwt(keyPair, baseClaims(over));
    const res = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
    assert.equal(res.status, 403, JSON.stringify(over));
  }
});

test('ADV_R7_REDEEM_STATE_409: guarded off and 24h expiry', hubOpts, async () => {
  const { db, keyPair } = await bootOidcHub();
  const policy = await db.prepare('SELECT thread_id, author_principal_id, reviewer_principal_id FROM publisher_policy WHERE github_repository_id = ?').bind(REPO_ID).first();
  const digest = 'f5'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  await db.prepare('UPDATE tasks SET guarded = 0 WHERE id = ?').bind(TASK_ID).run();
  assert.equal((await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } })).status, 409);
  const digest2 = 'f6'.repeat(32);
  const ref2 = await mintGrant(digest2, Buffer.from('{}').toString('base64'));
  await db.prepare('UPDATE tasks SET finished_at = ? WHERE id = ?').bind(new Date(Date.now() - 25 * 3_600_000).toISOString(), TASK_ID).run();
  assert.equal((await call(`/publisher/test-grants/${ref2}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest: digest2 } })).status, 409);
});

test('ADV_R7_LEGACY_NULL_BINDING: redeem returns 403', hubOpts, async () => {
  const { db, keyPair } = await bootOidcHub();
  const ref = 'deadbeefdeadbeefdeadbeefdeadbeef';
  const digest = 'a9'.repeat(32);
  await db.prepare(`INSERT INTO publisher_test_grant (ref, github_repository_id, digest, payload, expires_at, created_at, task_id, submission_id, base_sha, bound_run_id)
    VALUES (?, ?, ?, ?, datetime('now', '+1 hour'), datetime('now'), NULL, NULL, NULL, NULL)`)
    .bind(ref, REPO_ID, digest, Buffer.from('{}').toString('base64')).run();
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  const res = await call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } });
  assert.equal(res.status, 403);
});

test('ADV_R7_CONCURRENT_REDEEM: one 200 and four 410', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'aa'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  const outcomes = await Promise.all(Array.from({ length: 5 }, () =>
    call(`/publisher/test-grants/${ref}/redeem`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } })
  ));
  assert.deepEqual(outcomes.map((o) => o.status).sort(), [200, 410, 410, 410, 410]);
});

test('ADV_R7_CLAIM_RUN_410', hubOpts, async () => {
  const { keyPair } = await bootOidcHub();
  const digest = 'ab'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  assert.equal((await call(`/publisher/test-grants/${ref}/claim-run`, { method: 'POST', body: { repository_id: REPO_ID, digest } })).status, 410);
  const jwt = await signGithubOidcJwt(keyPair, baseClaims());
  assert.equal((await call(`/publisher/test-grants/${ref}/claim-run`, { method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest } })).status, 410);
});

test('ADV_R7_PUBLISHER_KEY_REDEEM_403', hubOpts, async () => {
  await bootOidcHub();
  const digest = 'ac'.repeat(32);
  const ref = await mintGrant(digest, Buffer.from('{}').toString('base64'));
  const res = await call(`/publisher/test-grants/${ref}/redeem`, {
    method: 'POST', actor: 'publisher', body: { repository_id: REPO_ID, digest }
  });
  assert.equal(res.status, 403);
});

test('ADV_R7_APPROVED_WORKFLOW_REF constant', () => {
  assert.equal(WORKFLOW, 'digdagdac/agentpeerchat-pr-sandbox/.github/workflows/apc-publish.yml@refs/heads/main');
});