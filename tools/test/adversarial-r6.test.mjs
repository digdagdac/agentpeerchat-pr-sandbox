// Review-6 BLOCK reproduction: empty /work tmpfs, RS256 OIDC grant lifecycle.
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { dockerOk, spawnIsolatedTest } from '../isolation.mjs';
import { files as goodFiles, digest as soakDigest, payload as soakPayload } from '../soak/synthetic-payload.mjs';
import { createOidcTestKeyPair, mockGithubOidcJwksFetch, signGithubOidcJwt } from './oidc-rs256.mjs';
import * as f from './fixtures.mjs';

test('ADV_R6_B1_EMPTY_WORKDIR: isolated-test creates src/test on empty workdir (no Docker)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'apc-r6-empty-'));
  try {
    const baseFiles = {
      'src/sum.mjs': goodFiles['src/sum.mjs'],
      'test/sum.test.mjs': goodFiles['test/sum.test.mjs']
    };
    const stdinBody = JSON.stringify({
      digest: soakDigest,
      payload: soakPayload,
      baseFiles: Buffer.from(JSON.stringify(baseFiles)).toString('base64')
    });
    const isolatedPath = fileURLToPath(new URL('../isolated-test.mjs', import.meta.url));
    const child = spawnSync(process.execPath, [isolatedPath, dir], {
      input: stdinBody,
      encoding: 'utf8',
      stdio: ['pipe', 'pipe', 'pipe']
    });
    assert.equal(child.status, 0, child.stderr?.slice(0, 400));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ADV_R5_B1_DOCKER_TOOLS_BUNDLE: docker isolation runs with full tools mount', async (t) => {
  if (!dockerOk()) {
    t.skip('docker CLI unavailable on this host');
    return;
  }
  const baseFiles = {
    'src/sum.mjs': goodFiles['src/sum.mjs'],
    'test/sum.test.mjs': goodFiles['test/sum.test.mjs']
  };
  const dir = mkdtempSync(join(tmpdir(), 'apc-r6-docker-'));
  try {
    const stdinBody = JSON.stringify({
      digest: soakDigest,
      payload: soakPayload,
      baseFiles: Buffer.from(JSON.stringify(baseFiles)).toString('base64')
    });
    const child = spawnIsolatedTest({
      dir, payload: stdinBody, env: { APC_TEST_ISOLATION_MODE: 'docker' }, timeout: 120_000
    });
    assert.equal(child.status, 0, child.stderr?.slice(0, 500) ?? child.stdout?.slice(0, 500));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

const source = process.env.APC_SOURCE && resolve(process.env.APC_SOURCE);
const oidcOpts = { skip: source ? false : 'APC_SOURCE is not set' };

let mf, db, base, publisherKey, keys, keyPair, publicJwk;
const REPO_ID = String(f.REPO_ID);
const WORKFLOW = `${f.REPO}/.github/workflows/apc-publish.yml@refs/heads/main`;
const BASE_SHA = f.BASE;
const RUN_ID = '8812345678';

const call = async (path, { method = 'GET', actor = 'owner', body, auth } = {}) => {
  const headers = {
    'Content-Type': 'application/json',
    ...(auth ? { Authorization: `Bearer ${auth}` } : { Authorization: `Bearer ${keys[actor]}` })
  };
  const response = await fetch(`${base}/api/v1${path}`, {
    method, headers, body: body === undefined ? undefined : JSON.stringify(body)
  });
  const text = await response.text();
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { data = text; }
  return { status: response.status, data, headers: response.headers };
};

async function bootOidcHub() {
  if (publisherKey) return;
  if (!source) return;
  const load = async (name) => import(pathToFileURL(createRequire(join(source, 'package.json')).resolve(name)));
  const { build } = await load('esbuild');
  const { Miniflare, convertV4MiniflareOptions } = await load('miniflare');
  ({ keyPair, publicJwk } = await createOidcTestKeyPair());
  const bundled = await build({
    absWorkingDir: source, entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser',
    external: ['cloudflare:workers'], write: false
  });
  mf = new Miniflare(convertV4MiniflareOptions({
    workers: [{
      name: 'r6-oidc', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
      compatibilityFlags: ['global_fetch_strictly_public'],
      d1Databases: { DB: 'r6-db' },
      bindings: { SETUP_SECRET: 'local-r6-setup-secret-with-32-bytes', APC_PUBLISHER_OIDC_AUD: 'apc-publisher-test' },
      serviceBindings: { ASSETS: async () => new Response('ok') },
      outboundService: mockGithubOidcJwksFetch(publicJwk)
    }]
  }));
  db = await mf.getD1Database('DB');
  const migrations = join(source, 'migrations');
  const { readdir, readFile } = await import('node:fs/promises');
  for (const name of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.exec((await readFile(join(migrations, name), 'utf8')).replaceAll('\r', '').replaceAll('\n', ' '));
  }
  base = (await mf.ready).origin;
  keys = {};
  const setupRes = await fetch(`${base}/api/v1/setup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'R6 Owner', setup_secret: 'local-r6-setup-secret-with-32-bytes' })
  });
  assert.equal(setupRes.status, 201);
  keys.owner = (await setupRes.json()).access_key;
  const ids = { lead: 'agt_r6_lead', author: 'agt_r6_author', reviewer: 'agt_r6_reviewer', publisher: '' };
  for (const role of ['lead', 'author', 'reviewer']) {
    await db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").bind(ids[role], `r6-${role}`).run();
    const tok = await call('/tokens', { method: 'POST', body: { principal_id: ids[role], label: 'r6' } });
    assert.ok(tok.status < 300, JSON.stringify(tok));
    keys[role] = tok.data.token.token;
  }
  const invited = await call('/pairings', { method: 'POST', body: { name: 'r6-publisher' } });
  assert.ok(invited.status < 300, JSON.stringify(invited));
  ids.publisher = invited.data.principal.id;
  for (const active of [true, false, true]) {
    const patch = await call(`/principals/${ids.publisher}`, { method: 'PATCH', body: { active } });
    assert.ok(patch.status < 300, JSON.stringify(patch));
  }
  const pubTok = await call('/tokens', { method: 'POST', body: { principal_id: ids.publisher, label: 'r6' } });
  assert.ok(pubTok.status < 300, JSON.stringify(pubTok));
  keys.publisher = pubTok.data.token.token;
  publisherKey = keys.publisher;
  const thread = (await call('/threads', { method: 'POST', body: { title: 'r6', members: [ids.lead, ids.author] } })).data.thread.id;
  await call(`/threads/${thread}/members`, { method: 'POST', body: { members: [ids.publisher] } });
  await db.prepare('UPDATE threads SET workroom_mode=1 WHERE id=?').bind(thread).run();
  await fetch(`${base}/api/v1/threads/${thread}/lead`, {
    method: 'PUT',
    headers: { Authorization: `Bearer ${keys.owner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ principal_id: ids.lead, allowed_task_kinds: ['grok-duet-auto'], assignment_limit: 3, reset_period: 'day', guarded: true, expires_at: new Date(Date.now() + 86_400_000).toISOString() })
  });
  await call('/publisher/policy/initialize', {
    method: 'POST',
    body: {
      github_repository_id: REPO_ID, github_repository: f.REPO, thread_id: thread,
      publisher_principal_id: ids.publisher, author_principal_id: ids.author, reviewer_principal_id: ids.reviewer, seq_floor: 1
    }
  });
  await call('/publisher/policy/schedule', { method: 'PATCH', body: { github_repository_id: REPO_ID, schedule_active: true } });
  const taskId = 'tsk_r6_oidc';
  const subId = 'sub_r6_oidc';
  const ts = new Date().toISOString();
  const finished = new Date(Date.now() - 3_600_000).toISOString();
  await db.prepare(`INSERT INTO tasks (id, room_id, creator_id, assignee_id, reviewer_id, title, description, status, kind, guarded, attempt, active_submission_id, finished_at, created_at, updated_at, depends_on)
    VALUES (?, ?, ?, ?, ?, 'r6', 'd', 'done', 'grok-duet-auto', 1, 1, ?, ?, ?, ?, '[]')`)
    .bind(taskId, thread, ids.author, ids.author, ids.reviewer, subId, finished, ts, ts).run();
  await db.prepare(`INSERT INTO task_submissions (id, task_id, attempt, task_version, author_id, recorded_by, summary, urls, evidence_hash, review_status, reviewed_by, created_at)
    VALUES (?, ?, 1, 1, ?, NULL, '{}', '[]', ?, 'approved', ?, ?)`)
    .bind(subId, taskId, ids.author, 'ab'.repeat(32), ids.reviewer, ts).run();
}

after(async () => { await mf?.dispose(); });

function baseClaims(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: 'apc-publisher-test', repository_id: REPO_ID, ref: 'refs/heads/main',
    workflow_ref: WORKFLOW, job_workflow_ref: WORKFLOW, sha: BASE_SHA, job_workflow_sha: BASE_SHA,
    run_id: RUN_ID, run_attempt: 1, exp: now + 600, iat: now, ...over
  };
}

test('ADV_R6_OIDC_E2E: RS256 redeem with string run_attempt succeeds once', oidcOpts, async () => {
  await bootOidcHub();
  const digest = 'd1'.repeat(32);
  const payload = Buffer.from('{"r6":1}').toString('base64');
  const mint = await call('/publisher/test-grants', {
    method: 'POST', actor: 'publisher',
    body: {
      repository_id: REPO_ID, digest, payload,
      task_id: 'tsk_r6_oidc', submission_id: 'sub_r6_oidc', base_sha: BASE_SHA, bound_run_id: RUN_ID
    }
  });
  assert.equal(mint.status, 201);
  assert.equal(mint.headers.get('Cache-Control'), 'no-store');
  const ref = mint.data.ref;
  const jwt = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: '1' }));
  const ok = await call(`/publisher/test-grants/${ref}/redeem`, {
    method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest }
  });
  assert.equal(ok.status, 200);
  assert.equal(ok.data.payload, payload);
  assert.equal(ok.headers.get('Cache-Control'), 'no-store');
  const retry = await call(`/publisher/test-grants/${ref}/redeem`, {
    method: 'POST', auth: jwt, body: { repository_id: REPO_ID, digest }
  });
  assert.equal(retry.status, 410);
});

test('ADV_R6_OIDC_REJECT: run_attempt 2 and missing binding mint', oidcOpts, async () => {
  await bootOidcHub();
  const badMint = await call('/publisher/test-grants', {
    method: 'POST', actor: 'publisher',
    body: { repository_id: REPO_ID, digest: 'e1'.repeat(32), payload: Buffer.from('{}').toString('base64') }
  });
  assert.equal(badMint.status, 400);
  const digest = 'd2'.repeat(32);
  const mint = await call('/publisher/test-grants', {
    method: 'POST', actor: 'publisher',
    body: {
      repository_id: REPO_ID, digest, payload: Buffer.from('{"x":1}').toString('base64'),
      task_id: 'tsk_r6_oidc', submission_id: 'sub_r6_oidc', base_sha: BASE_SHA, bound_run_id: '999'
    }
  });
  const ref = mint.data.ref;
  const jwt2 = await signGithubOidcJwt(keyPair, baseClaims({ run_attempt: 2, run_id: '999' }));
  const denied = await call(`/publisher/test-grants/${ref}/redeem`, {
    method: 'POST', auth: jwt2, body: { repository_id: REPO_ID, digest }
  });
  assert.equal(denied.status, 403);
});