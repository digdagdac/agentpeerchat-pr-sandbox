// Miniflare hub + RS256 mock JWKS for local OIDC/redeem self-tests (no APC_TEST_OIDC_STUB).
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createOidcTestKeyPair, mockGithubOidcJwksFetch } from './oidc-rs256.mjs';
import * as f from './fixtures.mjs';

const source = process.env.APC_SOURCE && resolve(process.env.APC_SOURCE);
export const hubOpts = { skip: source ? false : 'APC_SOURCE is not set' };

export const REPO_ID = String(f.REPO_ID);
export const WORKFLOW = `${f.REPO}/.github/workflows/apc-publish.yml@refs/heads/main`;
export const BASE_SHA = f.BASE;
export const TASK_ID = 'tsk_r7_oidc';
export const SUB_ID = 'sub_r7_oidc';

let mf, db, base, publisherKey, keys, keyPair, publicJwk;

export function baseClaims(over = {}) {
  const now = Math.floor(Date.now() / 1000);
  return {
    aud: 'apc-publisher-test', repository_id: REPO_ID, ref: 'refs/heads/main',
    workflow_ref: WORKFLOW, job_workflow_ref: WORKFLOW, sha: BASE_SHA, job_workflow_sha: BASE_SHA,
    run_id: '8812345678', run_attempt: 1, exp: now + 600, iat: now, ...over
  };
}

export async function call(path, { method = 'GET', actor = 'owner', body, auth } = {}) {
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
}

export async function bootOidcHub() {
  if (publisherKey) return { mf, db, keys, keyPair };
  assert.ok(source, 'APC_SOURCE is not set');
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
      name: 'r7-oidc', modules: true, script: bundled.outputFiles[0].text, compatibilityDate: '2026-10-02',
      compatibilityFlags: ['global_fetch_strictly_public'],
      d1Databases: { DB: 'r7-db' },
      bindings: { SETUP_SECRET: 'local-r7-setup-secret-with-32-bytes', APC_PUBLISHER_OIDC_AUD: 'apc-publisher-test' },
      serviceBindings: { ASSETS: async () => new Response('ok') },
      outboundService: mockGithubOidcJwksFetch(publicJwk)
    }]
  }));
  db = await mf.getD1Database('DB');
  const { readdir, readFile } = await import('node:fs/promises');
  const migrations = join(source, 'migrations');
  for (const name of (await readdir(migrations)).filter((n) => n.endsWith('.sql')).sort()) {
    await db.exec((await readFile(join(migrations, name), 'utf8')).replaceAll('\r', '').replaceAll('\n', ' '));
  }
  base = (await mf.ready).origin;
  keys = {};
  const setupRes = await fetch(`${base}/api/v1/setup`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: 'R7 Owner', setup_secret: 'local-r7-setup-secret-with-32-bytes' })
  });
  assert.equal(setupRes.status, 201);
  keys.owner = (await setupRes.json()).access_key;
  const ids = { lead: 'agt_r7_lead', author: 'agt_r7_author', reviewer: 'agt_r7_reviewer', publisher: '' };
  for (const role of ['lead', 'author', 'reviewer']) {
    await db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").bind(ids[role], `r7-${role}`).run();
    keys[role] = (await call('/tokens', { method: 'POST', body: { principal_id: ids[role], label: 'r7' } })).data.token.token;
  }
  const invited = await call('/pairings', { method: 'POST', body: { name: 'r7-publisher' } });
  ids.publisher = invited.data.principal.id;
  for (const active of [true, false, true]) await call(`/principals/${ids.publisher}`, { method: 'PATCH', body: { active } });
  keys.publisher = (await call('/tokens', { method: 'POST', body: { principal_id: ids.publisher, label: 'r7' } })).data.token.token;
  publisherKey = keys.publisher;
  const thread = (await call('/threads', { method: 'POST', body: { title: 'r7', members: [ids.lead, ids.author] } })).data.thread.id;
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
  await seedGrantTask(db, { taskId: TASK_ID, subId: SUB_ID, thread, author: ids.author, reviewer: ids.reviewer });
  return { mf, db, keys, keyPair };
}

export async function seedGrantTask(db, { taskId, subId, thread, author, reviewer, finishedAgoMs = 3_600_000, guarded = 1 }) {
  const ts = new Date().toISOString();
  const finished = new Date(Date.now() - finishedAgoMs).toISOString();
  await db.prepare(`DELETE FROM task_submissions WHERE id = ?`).bind(subId).run();
  await db.prepare(`DELETE FROM tasks WHERE id = ?`).bind(taskId).run();
  await db.prepare(`INSERT INTO tasks (id, room_id, creator_id, assignee_id, reviewer_id, title, description, status, kind, guarded, attempt, active_submission_id, finished_at, created_at, updated_at, depends_on)
    VALUES (?, ?, ?, ?, ?, 'r7', 'd', 'done', 'grok-duet-auto', ?, 1, ?, ?, ?, ?, '[]')`)
    .bind(taskId, thread, author, author, reviewer, guarded, subId, finished, ts, ts).run();
  await db.prepare(`INSERT INTO task_submissions (id, task_id, attempt, task_version, author_id, recorded_by, summary, urls, evidence_hash, review_status, reviewed_by, created_at)
    VALUES (?, ?, 1, 1, ?, NULL, '{}', '[]', ?, 'approved', ?, ?)`)
    .bind(subId, taskId, author, 'cd'.repeat(32), reviewer, ts).run();
}

export async function mintGrant(digest, payload, boundRunId = '8812345678', seedOpts = {}) {
  const policy = await db.prepare('SELECT thread_id, author_principal_id, reviewer_principal_id FROM publisher_policy WHERE github_repository_id = ?').bind(REPO_ID).first();
  await seedGrantTask(db, {
    taskId: TASK_ID, subId: SUB_ID, thread: policy.thread_id,
    author: policy.author_principal_id, reviewer: policy.reviewer_principal_id,
    ...seedOpts
  });
  const mint = await call('/publisher/test-grants', {
    method: 'POST', actor: 'publisher',
    body: {
      repository_id: REPO_ID, digest, payload,
      task_id: TASK_ID, submission_id: SUB_ID, base_sha: BASE_SHA, bound_run_id: boundRunId
    }
  });
  assert.equal(mint.status, 201);
  return mint.data.ref;
}

export async function disposeHub() {
  await mf?.dispose();
  mf = db = base = publisherKey = keys = keyPair = publicJwk = undefined;
}
