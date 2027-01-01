// The real AgentPeerChat server in Miniflare, with synthetic people. GitHub stays mocked.
// APC_SOURCE=<AgentPeerChat checkout with node_modules> node --test tools/test/hub.test.mjs
import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, before, test } from 'node:test';
import { pathToFileURL } from 'node:url';
import { loadLedgerState, mintTestGrant, redeemTestGrant, redeemTestGrantOidc } from '../ledger.mjs';
import { check, publish } from '../publish.mjs';
import { answer, BASE, baseFiles, GITHUB_RUN_ID, GITHUB_TOKEN, mockGithub, REPO, REPO_ID, requestText } from './fixtures.mjs';

const source = process.env.APC_SOURCE && resolve(process.env.APC_SOURCE), options = { skip: source ? false : 'APC_SOURCE is not set' };
const KIND = 'grok-duet-auto', HUB = 'https://hub.test';
const ids = { lead: 'agt_test_lead', worker: 'agt_test_worker' };
const hints = [], keys = {};
let mf, db, base, stateDir;

const call = async (path, { method = 'GET', actor = 'owner', body, key, fence } = {}) => {
  const headers = { 'Content-Type': 'application/json', ...(actor && { Authorization: `Bearer ${keys[actor]}` }), ...(key && { 'Idempotency-Key': key }), ...(fence && { 'X-AgentPeerChat-Receiver': fence }) };
  const response = await fetch(`${base}/api/v1${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
  return { status: response.status, data: await response.json() };
};
const ok = reply => { assert.ok(reply.status < 300, JSON.stringify(reply)); return reply.data; };
const post = async (path, body, opts) => ok(await call(path, { method: 'POST', body, key: crypto.randomUUID(), ...opts }));
const put = async (path, body) => ok(await call(path, { method: 'PUT', body }));
const count = async (sql, ...values) => (await db.prepare(sql).bind(...values).first()).n;

before(async () => {
  if (!source) return;
  const load = async name => import(pathToFileURL(createRequire(join(source, 'package.json')).resolve(name)));
  const { build } = await load('esbuild'), { Miniflare, convertV4MiniflareOptions } = await load('miniflare');
  stateDir = await mkdtemp(join(tmpdir(), 'apc-publish-hub-'));
  const bundled = await build({ absWorkingDir: source, entryPoints: ['src/cloudflare.ts'], bundle: true, format: 'esm', platform: 'browser', external: ['cloudflare:workers'], write: false });
  const hook = name => ({ url: `https://${name}.receiver.test/agentpeerchat/executor`, signing_key: 'a'.repeat(64) });
  mf = new Miniflare(convertV4MiniflareOptions({ resourcePersistencePath: stateDir, workers: [{ name: 'publish-test', modules: true, script: bundled.outputFiles[0].text,
    compatibilityDate: '2026-10-02', compatibilityFlags: ['global_fetch_strictly_public'], d1Databases: { DB: 'publish-db' },
    durableObjects: { NOTIFICATIONS: { className: 'MailboxHub', useSQLite: true } },
    bindings: { SETUP_SECRET: 'local-publish-test-setup-only', APC_TEST_OIDC_STUB: 'stub-oidc-hub-integration',
      AGENTPEERCHAT_EXECUTOR_WEBHOOKS: JSON.stringify({ [ids.lead]: hook('lead'), [ids.worker]: hook('worker') }) },
    serviceBindings: { ASSETS: async () => new Response('ok') },
    outboundService: async request => { hints.push(JSON.parse(await request.text())); return new Response(null, { status: 200 }); } }] }));
  db = await mf.getD1Database('DB'); base = (await mf.ready).origin;
  for (const name of (await readdir(join(source, 'migrations'))).filter(name => name.endsWith('.sql')).sort())
    await db.exec((await readFile(join(source, 'migrations', name), 'utf8')).replaceAll('\r', '').replaceAll('\n', ' '));
  keys.owner = (await post('/setup', { name: 'Test Owner', setup_secret: 'local-publish-test-setup-only' }, { actor: null })).access_key;
  ids.owner = ok(await call('/me')).principal.id;
  for (const name of ['lead', 'worker']) {
    await db.prepare("INSERT INTO principals(id,name,kind) VALUES(?,?,'agent')").bind(ids[name], name).run();
    keys[name] = (await post('/tokens', { principal_id: ids[name], label: 'Synthetic' })).token.token;
  }
  // The same steps as the setup guide: invite, enable, disable, enable, key, room.
  const invited = await post('/pairings', { name: 'pr-publisher' });
  ids.publisher = invited.principal.id;
  for (const active of [true, false, true]) ok(await call(`/principals/${ids.publisher}`, { method: 'PATCH', body: { active } }));
  keys.publisher = (await post('/tokens', { principal_id: ids.publisher, label: 'sandbox publisher' })).token.token;
  ids.invitation = invited.pairing.code;
  await put('/executors', { enabled: true });
  for (const [name, runtime] of [['lead', 'grokbot'], ['worker', 'duet']]) await put(`/executors/${ids[name]}`, { runtime, enabled: true });
});
after(async () => { await mf?.dispose(); if (stateDir) await rm(stateDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }); });

async function waitFor(find, what) {
  for (const until = Date.now() + 12_000; Date.now() < until;) { const value = await find(); if (value) return value; await new Promise(r => setTimeout(r, 25)); }
  assert.fail(`Timed out waiting for ${what}`);
}

async function room() {
  const thread = (await post('/threads', { title: 'Publisher test', members: [ids.lead, ids.worker] })).thread.id;
  await post(`/threads/${thread}/members`, { members: [ids.publisher] });
  for (const name of ['lead', 'worker']) await put(`/executors/rooms/${thread}/${ids[name]}`, { enabled: true });
  await db.prepare('UPDATE threads SET workroom_mode=1 WHERE id=?').bind(thread).run();
  await put(`/threads/${thread}/lead`, { principal_id: ids.lead, allowed_task_kinds: [KIND], assignment_limit: 3, reset_period: 'day', guarded: true, expires_at: new Date(Date.now() + 86_400_000).toISOString() });
  return thread;
}

// Owner asks, lead delegates, worker submits, lead decides: all through the public API.
async function approved(thread, summary, decision = 'approve') {
  const message = (await post('/messages', { thread_id: thread, type: 'text', content: requestText(), mentions: [ids.lead] })).message;
  let task = (await post(`/threads/${thread}/tasks`, { title: 'Reject non-integers', description: requestText(), kind: KIND, source_message_id: message.id, assignee_id: ids.worker, reviewer_id: ids.lead }, { actor: 'lead' })).task;
  const hint = await waitFor(() => hints.find(h => h.assignment_id === task.active_assignment_id), 'the wake of the worker');
  const item = ok(await call('/receiver/executions', { actor: 'worker' })).items.find(e => e.assignment_id === task.active_assignment_id);
  await post(`/receiver/executions/${item.event_id}/observe`, hint, { actor: 'worker' });
  ok(await call(`/tasks/${task.id}/assignment`, { actor: 'worker' }));
  const holder = 'publish-fixture-holder', { fence } = await post('/receiver/lease', { holder }, { actor: 'worker' });
  const binding = { executor_event_id: item.event_id, assignment_id: item.assignment_id, expected_attempt: item.attempt, generation: item.generation, payload_revision: item.payload_revision };
  await post(`/tasks/${task.id}/start`, binding, { actor: 'worker', fence });
  task = (await post(`/tasks/${task.id}/submit`, { ...binding, summary }, { actor: 'worker', fence })).task;
  await post(`/receiver/executions/${item.event_id}/ack`, {}, { actor: 'worker', fence });
  ok(await call('/receiver/lease', { method: 'DELETE', actor: 'worker', body: { holder, fence } }));
  if (decision) await post(`/tasks/${task.id}/review`, { decision, note: 'Checked', submission_id: task.active_submission_id, expected_attempt: task.attempt, expected_version: task.version }, { actor: 'lead' });
  return { message, task };
}

const contextFor = (thread, github, env = {}) => ({
  fetch: (url, init) => String(url).startsWith(HUB) ? fetch(base + String(url).slice(HUB.length), init) : github.fetch(url, init),
  baseFiles, now: Date.now,
  env: { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: BASE, GITHUB_RUN_ID, GH_TOKEN: GITHUB_TOKEN, APC_TOKEN: keys.publisher, APC_TEST_RESULT: 'success',
    APC_CONFIG: JSON.stringify({ url: HUB, room: thread, owner: ids.owner, author: ids.worker, reviewer: ids.lead }), ...env }
});
const claimInvitation = code => call('/pairings/request', { actor: null, method: 'POST', body: { code, token_hash: 'a'.repeat(64) } });
const inbox = (name, from) => count('SELECT count(*) AS n FROM deliveries d JOIN messages m ON m.seq=d.message_seq WHERE d.recipient_id=? AND m.sender_id=?', ids[name], from);

test('an approved room task becomes one draft and one reply that only the owner receives', options, async () => {
  const thread = await room(), { message, task } = await approved(thread, answer()), github = mockGithub();
  // A publication needs a permit, and a permit needs a policy.
  await post('/publisher/policy/initialize', { github_repository_id: String(REPO_ID), github_repository: REPO, thread_id: thread, publisher_principal_id: ids.publisher,
    author_principal_id: ids.worker, reviewer_principal_id: ids.lead, seq_floor: 1 });
  const wakes = await count('SELECT count(*) AS n FROM executor_events'), sent = hints.length;
  const { digest } = await check(contextFor(thread, github));
  for (let i = 0; i < 2; i++) assert.equal(await publish(contextFor(thread, github, { APC_DIGEST: digest })), 'published');
  assert.deepEqual([github.refs.size, github.pulls.length], [1, 1]);
  const replies = (await db.prepare('SELECT * FROM messages WHERE sender_id=?').bind(ids.publisher).all()).results;
  assert.equal(replies.length, 1);
  assert.deepEqual([replies[0].reply_to, replies[0].thread_id], [message.id, thread]);
  assert.ok(replies[0].content.includes(`https://github.com/${REPO}/pull/13`) && replies[0].content.includes(task.id));
  assert.deepEqual([await inbox('owner', ids.publisher), await inbox('lead', ids.publisher), await inbox('worker', ids.publisher)], [1, 0, 0]);
  await new Promise(r => setTimeout(r, 500));
  assert.deepEqual([await count('SELECT count(*) AS n FROM executor_events'), hints.length], [wakes, sent], 'no agent is woken');
  const permits = (await db.prepare('SELECT status FROM publisher_attempt').all()).results;
  assert.deepEqual(permits, [{ status: 'confirmed' }], 'the repeated run used the same permit');
  for (const table of ['publisher_attempt', 'publisher_night', 'publisher_policy']) await db.prepare(`DELETE FROM ${table}`).run();
});

test('a hostile submission leaves one coded reply and no GitHub request', options, async () => {
  const thread = await room(), github = mockGithub();
  await approved(thread, answer({ '.github/workflows/pr-check.yml': 'on: push\n' }));
  for (let i = 0; i < 2; i++) await assert.rejects(check(contextFor(thread, github)), { code: 'path_not_allowed' });
  const { results } = await db.prepare('SELECT content FROM messages WHERE sender_id=? AND thread_id=?').bind(ids.publisher, thread).all();
  assert.equal(results.length, 1); assert.ok(results[0].content.includes('path_not_allowed')); assert.equal(github.log.length, 0);
});

test('work that is still in review is not published', options, async () => {
  const thread = await room(), github = mockGithub();
  await approved(thread, answer(), null);
  assert.equal(await check(contextFor(thread, github)), null);
  await assert.rejects(publish(contextFor(thread, github, { APC_DIGEST: '0'.repeat(64) })), { code: 'nothing_to_publish' });
  assert.equal(github.log.length, 0);
});

test('the publisher key reads its room only and holds no other permission', options, async () => {
  const mine = await room(), other = (await post('/threads', { title: 'Another room', members: [ids.lead, ids.worker] })).thread.id;
  const { message, task } = await approved(mine, answer());
  const as = path => call(path, { actor: 'publisher' });
  assert.equal((await as(`/threads/${mine}/tasks`)).status, 200);
  for (const path of [`/threads/${other}/tasks`, `/threads/${other}/workroom`, `/threads/${other}`]) assert.ok([403, 404].includes((await as(path)).status), path);
  const direct = { actor: 'publisher', method: 'POST', key: crypto.randomUUID() };
  assert.ok((await call(`/tasks/${task.id}/review`, { ...direct, body: { decision: 'approve', note: 'x', submission_id: task.active_submission_id, expected_attempt: 1, expected_version: task.version } })).status >= 400);
  assert.ok((await call(`/threads/${mine}/tasks`, { ...direct, key: crypto.randomUUID(), body: { title: 'x', kind: KIND, source_message_id: message.id, assignee_id: ids.worker, reviewer_id: ids.lead } })).status >= 400);
  assert.equal((await call('/pairings', { ...direct, key: crypto.randomUUID(), body: { name: 'x' } })).status, 403, 'cannot invite');
  assert.equal((await call('/tokens', { ...direct, key: crypto.randomUUID(), body: { principal_id: ids.lead, label: 'x' } })).status, 403, 'cannot mint keys');
  const link = await call('/owner-login-links', { ...direct, key: crypto.randomUUID(), body: {} });
  assert.deepEqual([link.status, link.data.error?.code], [403, 'login_permission_required'], 'cannot open the workspace of the owner');
  const claim = await claimInvitation(ids.invitation);
  assert.deepEqual([claim.status, claim.data.error?.code], [410, 'invalid_pairing'], 'the unused invitation is dead');
});

test('an agent that was only enabled can become the owner, and check and publish refuse its key', options, async () => {
  const thread = await room(), github = mockGithub(), invited = await post('/pairings', { name: 'enabled-once' }), id = invited.principal.id;
  const enable = active => call(`/principals/${id}`, { method: 'PATCH', body: { active } });
  ok(await enable(true));
  keys.once = (await post('/tokens', { principal_id: id, label: 'Enabled once' })).token.token;
  await post(`/threads/${thread}/members`, { members: [id] });
  const { can_invite_agents, can_help_owner_login } = ok(await call('/me', { actor: 'once' })).principal;
  assert.deepEqual([can_invite_agents, can_help_owner_login], [1, 1], 'the server turns both on by default');
  const login = { actor: 'once', method: 'POST', key: crypto.randomUUID(), body: {} };
  assert.equal((await call('/owner-login-links', login)).status, 201, 'this is the danger');
  const env = { APC_TOKEN: keys.once, APC_DIGEST: '0'.repeat(64) };
  const refusedBoth = async () => { for (const action of [check, publish]) await assert.rejects(action(contextFor(thread, github, env)), { code: 'wrong_identity' }); };
  await refusedBoth();
  for (const flag of ['can_invite_agents', 'can_help_owner_login']) {   // each one alone is enough to stop
    ok(await call(`/principals/${id}`, { method: 'PATCH', body: { can_invite_agents: false, can_help_owner_login: false } }));
    ok(await call(`/principals/${id}`, { method: 'PATCH', body: { [flag]: true } }));
    await refusedBoth();
  }
  assert.equal((await claimInvitation(invited.pairing.code)).status, 200, 'its invitation still works');
  ok(await enable(false)); ok(await enable(true));
  assert.equal((await call('/me', { actor: 'once' })).status, 401, 'disabling revoked the key');
  env.APC_TOKEN = keys.once = (await post('/tokens', { principal_id: id, label: 'After disable and enable' })).token.token;
  assert.equal((await call('/owner-login-links', { ...login, key: crypto.randomUUID() })).status, 403);
  assert.equal(await check(contextFor(thread, github, env)), null, 'the repaired key passes');
  assert.equal(github.log.length, 0);
});

test('known limit: what a leaked publisher key can do is what tools/README.md says', options, async () => {
  const thread = await room(), as = (method, path, body) => call(path, { actor: 'publisher', method, body, key: crypto.randomUUID() });
  for (const path of ['/principals', '/agent-availability', '/task-settings', `/threads/${thread}`]) assert.equal((await as('GET', path)).status, 200, path);
  for (const members of [[ids.worker], [ids.owner]]) assert.equal((await as('POST', '/threads', { kind: 'direct', members })).status, 201);
  assert.equal((await as('POST', '/threads', { title: 'Group', members: [ids.owner, ids.worker] })).status, 201);
  const outsider = (await post('/agents', { name: 'outsider' })).principal.id;
  assert.equal((await as('POST', `/threads/${thread}/members`, { members: [outsider] })).status, 200);
  assert.equal((await as('PATCH', `/threads/${thread}`, { title: 'Renamed' })).status, 200);
  assert.equal((await as('PATCH', '/me', { name: 'pr-publisher-renamed' })).status, 200);
  const { message } = ok(await as('POST', '/messages', { thread_id: thread, type: 'text', content: 'wake', mentions: [ids.lead, ids.worker] }));
  await waitFor(() => hints.filter(hint => hint.message_id === message.id).length === 2, 'both agents to be woken by the mention');
});

test('disabling the publisher ends its access', options, async () => {
  const thread = await room();
  ok(await call(`/principals/${ids.publisher}`, { method: 'PATCH', body: { active: false } }));
  await assert.rejects(check(contextFor(thread, mockGithub())), { code: 'hub_denied' });
});

test('publisher D1 ledger matches tools/ledger.mjs against real hub routes', options, async () => {
  ok(await call(`/principals/${ids.publisher}`, { method: 'PATCH', body: { active: true, can_invite_agents: false, can_help_owner_login: false } }));
  keys.publisher = (await post('/tokens', { principal_id: ids.publisher, label: 'ledger smoke' })).token.token;
  const thread = await room();
  const repoKey = String(REPO_ID);
  ok(await call('/publisher/policy/initialize', {
    method: 'POST',
    body: {
      github_repository_id: repoKey,
      github_repository: REPO,
      thread_id: thread,
      publisher_principal_id: ids.publisher,
      author_principal_id: ids.worker,
      reviewer_principal_id: ids.lead,
      seq_floor: 1
    }
  }));
  ok(await call('/publisher/policy/schedule', { method: 'PATCH', body: { github_repository_id: repoKey, schedule_active: true } }));
  const taskId = 'tsk_hub_ledger', subId = 'sub_hub_ledger';
  const ts = new Date().toISOString(), finished = new Date(Date.now() - 3_600_000).toISOString();
  await db.prepare(`INSERT INTO tasks (id, room_id, creator_id, assignee_id, reviewer_id, title, description, status, kind, guarded, attempt, active_submission_id, finished_at, created_at, updated_at, depends_on)
    VALUES (?, ?, ?, ?, ?, 'hub ledger', 'd', 'done', 'grok-duet-auto', 1, 1, ?, ?, ?, ?, '[]')`)
    .bind(taskId, thread, ids.worker, ids.worker, ids.lead, subId, finished, ts, ts).run();
  await db.prepare(`INSERT INTO task_submissions (id, task_id, attempt, task_version, author_id, recorded_by, summary, urls, evidence_hash, review_status, reviewed_by, created_at)
    VALUES (?, ?, 1, 1, ?, NULL, '{}', '[]', ?, 'approved', ?, ?)`)
    .bind(subId, taskId, ids.worker, 'cd'.repeat(32), ids.lead, ts).run();
  const hubFetch = (url, init) => String(url).startsWith(HUB) ? fetch(base + String(url).slice(HUB.length), init) : fetch(url, init);
  const cfg = { url: HUB }, auth = `Bearer ${keys.publisher}`;
  const env = { GITHUB_REPOSITORY_ID: repoKey, APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'true' };
  const loaded = await loadLedgerState(hubFetch, cfg, env, { authHeader: auth });
  assert.ok(loaded && loaded.v === 1);
  const digest = 'b'.repeat(64), payload = Buffer.from('{"ledger":1}').toString('base64');
  const grantFields = { task_id: taskId, submission_id: subId, base_sha: BASE, bound_run_id: GITHUB_RUN_ID };
  const refOidc = await mintTestGrant(hubFetch, cfg, { digest, payload, env, authHeader: auth, ...grantFields });
  await assert.rejects(
    () => redeemTestGrantOidc(hubFetch, HUB, { ref: refOidc, digest, env, oidcJwt: keys.publisher }),
    { code: 'hub_denied' }
  );
  const hubRun = 'stub-run';
  assert.equal(await redeemTestGrantOidc(hubFetch, HUB, { ref: refOidc, digest, env, oidcJwt: 'stub-oidc-hub-integration' }), payload);
  await assert.rejects(
    () => redeemTestGrantOidc(hubFetch, HUB, { ref: refOidc, digest, env, oidcJwt: 'stub-oidc-hub-integration-2' }),
    err => err.code === 'payload_invalid' || err.code === 'hub_denied'
  );
  const digestLegacy = 'd'.repeat(64), payloadLegacy = Buffer.from('{"legacy":1}').toString('base64');
  await db.prepare(`DELETE FROM publisher_test_grant WHERE github_repository_id = ?`).bind(repoKey).run();
  await db.prepare(`INSERT INTO tasks (id, room_id, creator_id, assignee_id, reviewer_id, title, description, status, kind, guarded, attempt, active_submission_id, finished_at, created_at, updated_at, depends_on)
    VALUES ('tsk_hub_legacy', ?, ?, ?, ?, 'legacy', 'd', 'done', 'grok-duet-auto', 1, 1, 'sub_hub_legacy', ?, ?, ?, '[]')`)
    .bind(thread, ids.worker, ids.worker, ids.lead, finished, ts, ts).run();
  await db.prepare(`INSERT INTO task_submissions (id, task_id, attempt, task_version, author_id, recorded_by, summary, urls, evidence_hash, review_status, reviewed_by, created_at)
    VALUES ('sub_hub_legacy', 'tsk_hub_legacy', 1, 1, ?, NULL, '{}', '[]', ?, 'approved', ?, ?)`)
    .bind(ids.worker, 'ef'.repeat(32), ids.lead, ts).run();
  const refLegacy = await mintTestGrant(hubFetch, cfg, {
    digest: digestLegacy, payload: payloadLegacy, env, authHeader: auth,
    task_id: 'tsk_hub_legacy', submission_id: 'sub_hub_legacy', base_sha: BASE, bound_run_id: GITHUB_RUN_ID
  });
  assert.equal(await redeemTestGrant(hubFetch, cfg, { ref: refLegacy, digest: digestLegacy, authHeader: auth }), payloadLegacy);
  await assert.rejects(redeemTestGrant(hubFetch, cfg, { ref: refLegacy, digest: digestLegacy, authHeader: auth }), { code: 'payload_invalid' });
});
