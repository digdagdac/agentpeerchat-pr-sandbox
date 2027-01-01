import assert from 'node:assert/strict';
import { test } from 'node:test';
import { check, publish, REASONS, run } from '../publish.mjs';
import * as f from './fixtures.mjs';

const BRANCH = /^apc\/[0-9a-f]{12}$/;
const common = { GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) };
const checkCtx = (hub, env = {}) => ({ fetch: hub.fetch, env: { ...common, ...env }, baseFiles: f.baseFiles, now: () => f.NOW });
const both = (hub, gh) => (url, init) => String(url).startsWith('https://api.github.com/') ? gh.fetch(url, init) : hub.fetch(url, init);
const publishCtx = (hub, gh, digest, env = {}) => ({ fetch: both(hub, gh), env: { ...common, GH_TOKEN: f.GITHUB_TOKEN, APC_DIGEST: digest, APC_TEST_RESULT: 'success', ...env }, baseFiles: f.baseFiles, now: () => f.NOW });
const stops = (promise, code) => assert.rejects(promise, error => { assert.equal(error.code, code, error.stack); return true; });
const digestOf = async hub => (await check(checkCtx(hub))).digest;

async function refusedAtCheck(options, code, { replies = 1, env } = {}) {
  const hub = f.mockHub(options);
  await stops(check(checkCtx(hub, env)), code);
  assert.equal(hub.writes.filter(w => w.path === '/api/v1/messages').length, replies, `${code} replies`);
  if (replies) {
    const { headers, body } = hub.writes[0];
    assert.equal(headers['Idempotency-Key'], `apc-pr-refused-sub_one-${code}`);
    assert.deepEqual([body.thread_id, body.reply_to, body.mentions, body.type], [f.config.room, 'msg_one', [f.config.owner], 'text']);
    assert.ok(body.content.includes(code));
  }
}

test('check accepts an approved submission and hands over only its files and hash', async () => {
  const hub = f.mockHub(), out = await check(checkCtx(hub));
  assert.deepEqual(Object.keys(out).sort(), ['digest', 'testRef']);
  assert.match(out.digest, /^[0-9a-f]{64}$/); assert.match(out.testRef, /^[0-9a-f]{32}$/);
  const grant = hub.testGrants.get(out.testRef);
  assert.deepEqual(JSON.parse(Buffer.from(grant.payload, 'base64')), f.goodFiles);
  assert.equal(hub.writes.filter(w => w.path === '/api/v1/messages').length, 0);
});

test('check with nothing to do stops quietly', async () => {
  const none = async options => { const hub = f.mockHub(options); assert.equal(await check(checkCtx(hub)), null); assert.equal(hub.writes.filter(w => w.path === '/api/v1/messages').length, 0); };
  await none({ tasks: [] });
  for (const task of [{ status: 'in_review' }, { status: 'cancelled' }, { kind: 'other' }, { guarded: 0 }, { room_id: 'thr_other' }, { assignee_id: 'agt_x' }, { reviewer_id: 'agt_x' }, { source_message_id: null },
    { finished_at: null }, { finished_at: new Date(f.NOW - 25 * 3600_000).toISOString() }, { finished_at: new Date(f.NOW + 3600_000).toISOString() }]) await none({ task });
  await none({ message: { content: 'An ordinary request without the marker' } });
});

test('check takes the newest finished request only', async () => {
  const hub = f.mockHub({ tasks: [{ seq: 6, id: 'tsk_old', active_submission_id: 'sub_older' }, { seq: 7 }, { seq: 8, status: 'in_progress' }] });
  assert.ok(await check(checkCtx(hub)));
  assert.deepEqual(hub.log.filter(r => r.path.includes('/messages/')).map(r => r.path), ['/api/v1/messages/msg_one']);
});

test('check refuses a source that is not the owner’s own request, without replying', async () => {
  for (const message of [{ sender_id: 'agt_author' }, { reply_to: 'msg_zero' }, { thread_id: 'thr_other' }, { type: 'json', content: { text: f.requestText() } }])
    await refusedAtCheck({ message }, 'source_not_owner', { replies: 0 });
});

test('check refuses a submission without the two required people', async () => {
  for (const submission of [{ author_id: 'agt_x' }, { recorded_by: f.config.owner }]) await refusedAtCheck({ submission }, 'submission_author');
  for (const submission of [{ review_status: 'pending' }, { review_status: null }, { reviewed_by: f.config.owner }, { reviewed_by: f.config.author }]) await refusedAtCheck({ submission }, 'not_approved');
  await refusedAtCheck({ submission: { attempt: 2 } }, 'submission_missing');
  await refusedAtCheck({ submission: { id: 'sub_other' } }, 'submission_missing');
});

test('check refuses a base that is not this main commit', async () => {
  const other = 'b'.repeat(40);
  await refusedAtCheck({ message: { content: f.requestText(other) } }, 'base_stale');
  await refusedAtCheck({ summary: f.answer(f.goodFiles, { base: other }) }, 'base_mismatch');
  await refusedAtCheck({}, 'base_stale', { env: { GITHUB_SHA: other } });
});

test('check reports a bad marker or a hostile submission once, by code', async () => {
  await refusedAtCheck({ message: { content: 'APC-PR base=main' } }, 'marker_invalid');
  await refusedAtCheck({ summary: f.answer({ '../x': 'y' }) }, 'path_not_allowed');
  await refusedAtCheck({ summary: 'x'.repeat(4001) }, 'submission_oversize');
  const hub = f.mockHub({ summary: 'nope' });
  for (let i = 0; i < 3; i++) await stops(check(checkCtx(hub)), 'submission_format');
  assert.equal(hub.posts.size, 1, 'three runs leave one message');
});

test('check stops when run from elsewhere or configured wrongly, before any request', async () => {
  for (const env of [{ GITHUB_REPOSITORY: 'someone/fork' }, { GITHUB_REPOSITORY_ID: '1' }, { GITHUB_REF: 'refs/heads/dev' }, { GITHUB_SHA: 'main' }]) {
    const hub = f.mockHub(); await stops(check(checkCtx(hub, env)), 'wrong_context'); assert.equal(hub.log.length, 0);
  }
  const bad = over => JSON.stringify({ ...f.config, ...over });
  for (const env of [{ APC_CONFIG: '' }, { APC_CONFIG: '{' }, { APC_CONFIG: bad({ url: 'http://hub.test' }) }, { APC_CONFIG: bad({ url: 'https://hub.test/path' }) }, { APC_CONFIG: bad({ url: 'https://u:p@hub.test' }) },
    { APC_CONFIG: bad({ room: '../x' }) }, { APC_CONFIG: bad({ extra: 1 }) }, { APC_CONFIG: bad({ reviewer: f.config.author }) }, { APC_TOKEN: '' }, { APC_TOKEN: 'a\nb' }]) {
    const hub = f.mockHub(); await stops(check(checkCtx(hub, env)), 'config_invalid'); assert.equal(hub.log.length, 0);
  }
});

test('check stops when the key belongs to a person or to one of the two agents', async () => {
  for (const me of [{ id: 'hum_x', kind: 'human' }, { id: f.config.owner, kind: 'owner' }, { id: f.config.author, kind: 'agent' }, { id: f.config.reviewer, kind: 'agent' }, undefined]) {
    const hub = f.mockHub(); hub.me = me;
    await stops(check(checkCtx(hub)), 'wrong_identity'); assert.equal(hub.log.length, 1);
  }
});

test('check and publish stop when the key can invite agents or open the owner’s workspace', async () => {
  for (const flag of ['can_invite_agents', 'can_help_owner_login']) for (const value of [1, undefined, null, '0', false, true]) {
    const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
    hub.me[flag] = value; hub.log.length = 0;
    await stops(check(checkCtx(hub)), 'wrong_identity');
    await stops(publish(publishCtx(hub, gh, digest)), 'wrong_identity');
    assert.deepEqual([hub.log.length, hub.writes.length, gh.log.length], [2, 0, 0], `${flag} ${value}`);
  }
});

test('check fails closed on server trouble and on unsafe identifiers', async () => {
  const forced = async (response, code) => { const hub = f.mockHub(); hub.override = (m, path) => path.endsWith('/me') ? null : response(); await stops(check(checkCtx(hub)), code); };
  await forced(() => new Response('{}', { status: 401 }), 'hub_denied');
  await forced(() => new Response('{}', { status: 403 }), 'hub_denied');
  await forced(() => new Response('{}', { status: 500 }), 'hub_unavailable');
  await forced(() => new Response('<html>', { status: 200 }), 'hub_unavailable');
  await forced(() => new Response('{"items":1}', { status: 200 }), 'hub_unavailable');
  await forced(() => new Response(`{"items":[],"pad":"${'x'.repeat(9_000_000)}"}`, { status: 200 }), 'hub_unavailable');
  await forced(() => { throw TypeError('fetch failed'); }, 'hub_unavailable');
  for (const task of [{ source_message_id: '../../me' }, { active_submission_id: 'sub/../x' }, { id: 'a\r\nb' }, { seq: 1.5 }]) {
    const hub = f.mockHub({ task }); assert.equal(await check(checkCtx(hub)), null); assert.ok(hub.log.length >= 2);
  }
});

test('publish makes one commit, one branch, one draft and one reply', async () => {
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
  assert.equal(await publish(publishCtx(hub, gh, digest)), 'published');
  assert.deepEqual(gh.writes.map(r => r.path), ['/git/trees', '/git/commits', '/git/refs', '/pulls']);
  const [tree, commit, ref, pull] = gh.writes.map(r => r.body);
  assert.deepEqual(tree, { base_tree: f.BASE_TREE, tree: Object.entries(f.goodFiles).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })) });
  assert.deepEqual(commit.parents, [f.BASE]);
  assert.match(ref.ref.slice('refs/heads/'.length), BRANCH);
  assert.deepEqual([pull.draft, pull.base, pull.head], [true, 'main', ref.ref.slice('refs/heads/'.length)]);
  const msg = hub.writes.find(w => w.path === '/api/v1/messages');
  const { headers, body } = msg;
  assert.equal(hub.writes.filter(w => w.path === '/api/v1/messages').length, 1);
  assert.equal(headers['Idempotency-Key'], 'apc-pr-sub_one');
  assert.deepEqual([body.thread_id, body.reply_to, body.mentions], [f.config.room, 'msg_one', [f.config.owner]]);
  assert.ok(body.content.includes(`https://github.com/${f.REPO}/pull/13`) && body.content.includes('tsk_one'));
});

test('no string from the room reaches a branch, title, body, commit message or path', async () => {
  const run = async text => {
    const hub = f.mockHub({ message: { content: `${f.requestText()}\n${text}` }, task: { title: text, description: text } }), gh = f.mockGithub();
    await publish(publishCtx(hub, gh, await digestOf(hub)));
    return JSON.stringify(gh.log.map(({ method, path, body }) => ({ method, path, body })));
  };
  const plain = await run('x'), hostile = await run('$(touch /tmp/x) ${{ secrets.A }} `id` ::set-output:: MARKERTEXT');
  assert.equal(hostile, plain); assert.ok(!hostile.includes('MARKERTEXT'));
});

test('publish repeated any number of times changes nothing more', async () => {
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
  for (let i = 0; i < 3; i++) assert.equal(await publish(publishCtx(hub, gh, digest)), 'published');
  assert.deepEqual([gh.refs.size, gh.pulls.length, hub.posts.size], [1, 1, 1]);
});

test('a lost response at any write is repaired by the next run', async () => {
  for (const [side, step, code] of [['gh', 'tree', 'github_unavailable'], ['gh', 'commit', 'github_unavailable'], ['gh', 'ref', 'github_unavailable'], ['gh', 'pull', 'github_unavailable'], ['hub', 'reply', 'hub_unavailable']]) {
    const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
    ({ hub, gh })[side].lose = step;
    await stops(publish(publishCtx(hub, gh, digest)), code);
    assert.equal(await publish(publishCtx(hub, gh, digest)), 'published', step);
    assert.deepEqual([gh.refs.size, gh.pulls.length, hub.posts.size], [1, 1, 1], step);
  }
});

test('two runs racing leave one branch and one draft', async () => {
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
  const results = await Promise.allSettled([1, 2].map(() => publish(publishCtx(hub, gh, digest))));
  assert.ok(results.some(r => r.status === 'fulfilled'));
  assert.equal(await publish(publishCtx(hub, gh, digest)), 'published');
  assert.deepEqual([gh.refs.size, gh.pulls.length], [1, 1]);
});

async function refusedAtPublish(prepare, code, { env, writes = [], replies = 1, github } = {}) {
  const hub = f.mockHub(), gh = f.mockGithub(github), digest = await digestOf(hub);
  await prepare?.(hub, gh, digest);
  await stops(publish(publishCtx(hub, gh, digest, env)), code);
  assert.deepEqual(gh.writes.map(r => r.path), writes, code);
  assert.equal(hub.writes.filter(w => w.path === '/api/v1/messages').length, replies, `${code} replies`);
  return { hub, gh, digest };
}

test('publish refuses when the test job did not succeed, without contacting GitHub', async () => {
  for (const APC_TEST_RESULT of ['failure', 'cancelled', 'skipped', '', undefined, 'Success']) {
    const { gh } = await refusedAtPublish(null, 'tests_failed', { env: { APC_TEST_RESULT } });
    assert.equal(gh.log.length, 0);
  }
});

test('publish stops before a write when the tree of the base commit is missing or malformed', async () => {
  for (const tree of [undefined, null, {}, { sha: 'x' }, { sha: f.BASE_TREE.toUpperCase().replace('7', 'G') }])
    await refusedAtPublish((hub, gh) => { gh.override = (m, p) => p === `/git/commits/${f.BASE}` ? new Response(JSON.stringify({ sha: f.BASE, tree })) : null; }, 'github_unavailable', { replies: 0 });
});

test('a newer request that finishes after check gets no refusal and is published by the next run', async () => {
  for (const APC_TEST_RESULT of ['success', 'failure']) {
    const hub = f.mockHub(), gh = f.mockGithub(), first = await digestOf(hub);
    hub.task = { ...hub.task, id: 'tsk_two', seq: 8, active_submission_id: 'sub_two', source_message_id: 'msg_two' };
    hub.submission = { ...hub.submission, id: 'sub_two' };
    await stops(publish(publishCtx(hub, gh, first, { APC_TEST_RESULT })), 'content_changed');
    assert.deepEqual([hub.writes.filter(w => w.path === '/api/v1/messages').length, gh.log.length], [0, 0], 'nothing is said about a request that was not tested');
    assert.equal(await publish(publishCtx(hub, gh, await digestOf(hub))), 'published');
    assert.deepEqual([...hub.posts.keys()], ['apc-pr-sub_two']);
  }
});

test('publish refuses content that differs from what check approved, without a message', async () => {
  await refusedAtPublish(hub => { hub.submission.summary = f.answer({ 'src/sum.mjs': 'export const sum = 1;\n' }); }, 'content_changed', { replies: 0 });
  await refusedAtPublish(null, 'content_changed', { env: { APC_DIGEST: '0'.repeat(64) }, replies: 0 });
  await refusedAtPublish(null, 'content_changed', { env: { APC_DIGEST: '' }, replies: 0 });
});

test('publish refuses when the task changed after check', async () => {
  await refusedAtPublish(hub => { hub.submission.review_status = 'changes_requested'; }, 'not_approved');
  await refusedAtPublish(hub => { hub.task.status = 'cancelled'; }, 'nothing_to_publish', { replies: 0 });
});

test('publish refuses when main moved, also at the last moment', async () => {
  await refusedAtPublish((hub, gh) => { gh.main = 'c'.repeat(40); }, 'base_stale');
  await refusedAtPublish((hub, gh) => { gh.override = (m, p) => { if (m === 'POST' && p === '/git/commits') gh.main = 'c'.repeat(40); }; }, 'base_stale', { writes: ['/git/trees', '/git/commits'] });
  await refusedAtPublish((hub, gh) => { gh.override = (m, p) => { if (m === 'POST' && p === '/git/refs') gh.main = 'c'.repeat(40); }; }, 'base_stale', { writes: ['/git/trees', '/git/commits', '/git/refs'] });
});

test('publish refuses a branch or draft that is not its own work', async () => {
  const published = async (hub, gh, digest) => { await publish(publishCtx(hub, gh, digest)); gh.log.length = 0; hub.log.length = 0; };
  await refusedAtPublish(async (hub, gh, digest) => { await published(hub, gh, digest); for (const c of gh.commits.values()) c.tree.sha = 'd'.repeat(40); }, 'conflict', { writes: ['/git/trees'] });
  await refusedAtPublish(async (hub, gh, digest) => { await published(hub, gh, digest); for (const c of gh.commits.values()) c.parents = [{ sha: 'd'.repeat(40) }]; }, 'conflict', { writes: ['/git/trees'] });
  await refusedAtPublish(async (hub, gh, digest) => { await published(hub, gh, digest); gh.pulls[0].user = { login: 'someone', id: 5, type: 'User' }; }, 'conflict', { writes: ['/git/trees'] });
  await refusedAtPublish(async (hub, gh, digest) => { await published(hub, gh, digest); gh.pulls.push({ ...gh.pulls[0], number: 99 }); }, 'conflict', { writes: ['/git/trees'] });
  await refusedAtPublish(null, 'conflict', { github: { author: { login: 'someone', id: 5, type: 'User' } }, writes: ['/git/trees', '/git/commits', '/git/refs', '/pulls'] });
});

test('publish never reopens a closed draft', async () => {
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
  await publish(publishCtx(hub, gh, digest)); gh.pulls[0].state = 'closed'; gh.log.length = 0;
  assert.equal(await publish(publishCtx(hub, gh, digest)), 'published');
  assert.deepEqual(gh.writes.map(r => r.path), ['/git/trees']); assert.equal(gh.pulls.length, 1);
});

test('a forbidden draft says so and succeeds once the setting is fixed', async () => {
  const { hub, gh, digest } = await refusedAtPublish((h, g) => { g.override = (m, p) => m === 'POST' && p === '/pulls' ? new Response('{}', { status: 403 }) : null; }, 'pr_forbidden',
    { writes: ['/git/trees', '/git/commits', '/git/refs', '/pulls'] });
  gh.override = null;
  assert.equal(await publish(publishCtx(hub, gh, digest)), 'published');
  assert.deepEqual([gh.refs.size, gh.pulls.length, hub.posts.size], [1, 1, 2]);
});

test('GitHub trouble fails closed', async () => {
  await refusedAtPublish((h, g) => { g.override = () => new Response('{}', { status: 403 }); }, 'github_denied', { replies: 0 });
  await refusedAtPublish((h, g) => { g.override = () => new Response('{}', { status: 502 }); }, 'github_unavailable', { replies: 0 });
  await refusedAtPublish((h, g) => { g.override = (m, p) => p === '/git/ref/heads/main' ? new Response('{"object":{}}') : null; }, 'base_stale');
});

test('a reply limited or conflicting in the room is reported by code', async () => {
  const cases = [[429, 'reply_limited'], [409, 'reply_conflict'], [400, 'hub_unavailable']];
  for (const [status, code] of cases) {
    const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
    hub.override = (m, p) => m === 'POST' && p === '/api/v1/messages' ? new Response('{}', { status }) : null;
    await stops(publish(publishCtx(hub, gh, digest)), code);
    assert.equal(gh.pulls.length, 1);
  }
});

test('a manual publish takes a permit before GitHub and confirms it before the reply, and writes nothing without one', async () => {
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub), ctx = publishCtx(hub, gh, digest), order = [];
  ctx.fetch = (url, init) => { if (init.method !== 'GET' && init.method) order.push(new URL(url).pathname.split('/').at(-1)); return both(hub, gh)(url, init); };
  assert.equal(await publish(ctx), 'published');
  assert.deepEqual(order, ['reserve', 'trees', 'commits', 'refs', 'pulls', 'confirm', 'messages']);
  const sent = hub.log.find(r => r.path.endsWith('/permit/reserve')).body;
  assert.deepEqual(sent, { repository_id: String(f.REPO_ID), task_id: 'tsk_one', submission_id: 'sub_one', digest, base_sha: f.BASE, manual: true });
  for (const [status, code] of [[404, 'hub_unavailable'], [409, 'state_unavailable'], [503, 'hub_unavailable']]) {
    const refusing = f.mockHub(), github = f.mockGithub();
    refusing.override = (m, p) => p.endsWith('/permit/reserve') ? new Response('{}', { status }) : null;
    await stops(publish(publishCtx(refusing, github, digest)), code);
    assert.deepEqual([github.log.length, refusing.posts.size], [0, 0]);
  }
});

test('each credential goes only to its own server', async () => {
  const hub = f.mockHub(), gh = f.mockGithub();
  await publish(publishCtx(hub, gh, await digestOf(hub)));
  assert.ok(!JSON.stringify(gh.log).includes(f.HUB_TOKEN)); assert.ok(!JSON.stringify(hub.log).includes(f.GITHUB_TOKEN));
  assert.ok(!JSON.stringify(gh.log).includes(f.config.url));
});

test('the log carries one known code and nothing else', async () => {
  const lines = async (mode, ctx) => { const out = []; const status = await run(mode, { ...ctx, log: line => out.push(line), output: () => {} }); return [status, ...out]; };
  const secret = 'PRIVATE ROOM TEXT';
  assert.deepEqual(await lines('check', checkCtx(f.mockHub())), [0, 'apc-publish: ready']);
  assert.deepEqual(await lines('check', checkCtx(f.mockHub({ tasks: [] }))), [0, 'apc-publish: nothing_to_publish']);
  assert.deepEqual(await lines('check', checkCtx(f.mockHub({ summary: secret }))), [1, 'apc-publish: submission_format']);
  assert.deepEqual(await lines('check', { ...checkCtx(f.mockHub()), baseFiles: null }), [1, 'apc-publish: internal_error']);
  assert.deepEqual(await lines('else', checkCtx(f.mockHub())), [1, 'apc-publish: internal_error']);
  const broken = f.mockHub(); broken.override = () => { throw Error(`${secret} ${f.HUB_TOKEN}`); };
  assert.deepEqual(await lines('check', checkCtx(broken)), [1, 'apc-publish: hub_unavailable']);
  const hub = f.mockHub(), gh = f.mockGithub(), digest = await digestOf(hub);
  assert.deepEqual(await lines('publish', publishCtx(hub, gh, digest)), [0, 'apc-publish: published']);
  for (const code of Object.keys(REASONS)) assert.match(code, /^[a-z_]+$/);
});

test('a failed refusal message does not hide the reason', async () => {
  const hub = f.mockHub({ summary: 'nope' }); hub.override = m => m === 'POST' ? new Response('{}', { status: 429 }) : null;
  await stops(check(checkCtx(hub)), 'submission_format');
});
