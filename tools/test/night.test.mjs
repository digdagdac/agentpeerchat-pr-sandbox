import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  COMPLETED_TASK_ID, NIGHT_PUBLISH_MAX, emptyState, gateSchedule, inNightWindow, kstClock,
  nightKey, rankCandidates, readWorkroom, rollState, saveState, selectScheduled
} from '../night.mjs';
import { check, publish, run } from '../publish.mjs';
import * as f from './fixtures.mjs';

const SCHEDULE_ENV = {
  APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'true', APC_SCHEDULE_PHASE: 'check'
};
const KST_IN = Date.parse('2026-12-31T14:00:00.000Z'); // 23:00 KST
const common = { ...f.config, GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) };

function hubWorkroom(pages, lead = { principal_id: 'agt_lead', delegated_policy: { remaining: 1 } }) {
  const hub = f.mockHub();
  const orig = hub.fetch;
  hub.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.includes('/workroom')) {
      const after = Number(new URL(url).searchParams.get('task_after') || 0);
      const page = pages.find(p => p.after === after) ?? { tasks: [], tasks_has_more: false };
      hub.log.push({ method: init?.method ?? 'GET', path, body: null });
      return new Response(JSON.stringify({ ...page, lead, tasks_has_more: page.has_more ?? false, tasks_next_cursor: page.next ?? after }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return orig(url, init);
  };
  return hub;
}

test('night window and nightKey follow KST 22:07–05:47', () => {
  assert.ok(inNightWindow(KST_IN));
  assert.ok(!inNightWindow(Date.parse('2026-12-31T06:00:00.000Z')));
  assert.equal(nightKey(KST_IN), '20261231');
  assert.equal(nightKey(Date.parse('2026-12-31T20:50:00.000Z')), '20270101'); // 05:50 KST -> morning side of night started prior evening
});

test('disabled schedule is idle without touching the room', async () => {
  const hub = f.mockHub();
  const lines = [];
  const status = await run('check', {
    fetch: hub.fetch, env: { ...common, APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'false' },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, ['apc-publish: schedule_idle']);
  assert.equal(hub.log.filter(r => r.path?.includes('tasks')).length, 0);
});

test('defer when workroom pages are incomplete', async () => {
  const state = emptyState(1);
  const t = { ...f.mockHub().task, seq: 5, finished_at: new Date(KST_IN - 60_000).toISOString(), submissions: [{ id: 'sub_one', attempt: 1, author_id: f.config.author, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const pick = selectScheduled(state, { ...SCHEDULE_ENV }, KST_IN, { tasks: [t], complete: false, lead: { principal_id: 'l' } }, f.config);
  assert.deepEqual(pick, { mode: 'idle', code: 'schedule_deferred' });
});

test('skips the frozen PR14 task and prefers oldest approved', () => {
  const state = emptyState(1);
  const base = f.mockHub().task;
  const old = { ...base, id: 'tsk_old', seq: 1, source_message_id: 'msg_old', active_submission_id: 'sub_old', finished_at: new Date(KST_IN - 120_000).toISOString(),
    submissions: [{ id: 'sub_old', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const frozen = { ...old, id: COMPLETED_TASK_ID, seq: 2, active_submission_id: 'sub_frz', finished_at: new Date(KST_IN - 60_000).toISOString() };
  const { chosen } = rankCandidates({ tasks: [old, frozen], config: f.config, now: KST_IN, state, windowMs: 86400_000 });
  assert.equal(chosen?.task.id, 'tsk_old');
});

test('scheduled check then publish respects duplicate cap', async () => {
  const task = { ...f.mockHub().task, seq: 1, submissions: [{ id: 'sub_one', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const hub = hubWorkroom([{ after: 0, tasks: [task], has_more: false }]);
  const gh = f.mockGithub();
  const both = (url, init) => String(url).startsWith('https://api.github.com/') ? gh.fetch(url, init) : hub.fetch(url, init);
  const env = { ...common, ...SCHEDULE_ENV };
  const ctx = phase => ({ fetch: both, env: { ...env, APC_SCHEDULE_PHASE: phase }, baseFiles: f.baseFiles, now: () => KST_IN, log: () => {}, output: () => {} });
  const digest = (await check(ctx('check'))).digest;
  assert.ok(digest);
  await publish({ ...ctx('publish'), env: { ...ctx('publish').env, GH_TOKEN: f.GITHUB_TOKEN, APC_DIGEST: digest, APC_TEST_RESULT: 'success' } });
  assert.equal(hub.ledgerState.published, 1);
  const lines = [];
  const status = await run('check', { ...ctx('check'), log: l => lines.push(l), output: () => {} });
  assert.equal(status, 0);
  assert.ok(lines.some(l => l.includes('nothing_to_publish')));
});

test('publish limit stops new work but allows nothing_to_publish code', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-night-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = emptyState(1);
  state.night = nightKey(KST_IN);
  state.published = NIGHT_PUBLISH_MAX;
  saveState(statePath, state);
  const gate = gateSchedule(state, SCHEDULE_ENV, KST_IN);
  assert.equal(gate.code, 'schedule_limit_published');
});

test('schedule probe simulates attempt 1 outside window as outside_window', async () => {
  const hub = f.mockHub({ ledgerState: emptyState(1) });
  const lines = [];
  const status = await run('schedule-probe', {
    fetch: hub.fetch, env: { ...common, ...SCHEDULE_ENV },
    baseFiles: f.baseFiles, now: () => Date.parse('2026-12-31T06:00:00.000Z'), log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, ['apc-publish: schedule_outside_window']);
});

// ---- A selected task whose run ended without a result

const nightTask = (id, seq) => ({ ...f.mockHub().task, id, seq, source_message_id: `msg_${id}`, active_submission_id: `sub_${id}`, finished_at: new Date(KST_IN - 60_000 + seq).toISOString(),
  submissions: [{ id: `sub_${id}`, attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] });
const pickFrom = (state, ...tasks) => selectScheduled(state, SCHEDULE_ENV, KST_IN, { tasks, complete: true }, f.config);
const started = over => Object.assign(emptyState(1), { night: nightKey(KST_IN) }, over);

test('an unfinished task is tried once more and then gives way to the next one', () => {
  for (const phase of ['pending', 'recover']) {
    const state = started(), tasks = [nightTask('a', 1), nightTask('b', 2)];
    assert.equal(pickFrom(state, ...tasks).task.id, 'a');
    state.tasks.a.phase = phase;
    assert.equal(pickFrom(state, ...tasks).task.id, 'a');
    assert.deepEqual([state.recoveries, state.tasks.a.unfinished], [1, 1]);
    assert.equal(pickFrom(state, ...tasks).task.id, 'b', phase);
    assert.deepEqual([state.tasks.a.phase, state.tasks.a.last_code, state.recoveries], ['failed', 'not_finished', 1]);
  }
});

test('without recoveries left an unfinished task fails at once, and the limits are checked again', () => {
  const selected = { task_id: 'a', submission_id: 'sub_a', message_id: 'msg_a' };
  let state = started({ recoveries: 6, selected, tasks: { a: { phase: 'pending' } } });
  assert.equal(pickFrom(state, nightTask('a', 1), nightTask('b', 2)).task.id, 'b');
  assert.deepEqual([state.tasks.a.phase, state.recoveries], ['failed', 6]);
  state = started({ published: NIGHT_PUBLISH_MAX, selected, tasks: { a: { phase: 'pending', unfinished: 1 } } });
  assert.deepEqual(pickFrom(state, nightTask('a', 1), nightTask('b', 2)), { mode: 'idle', code: 'schedule_limit_published', changed: true });
  assert.equal(state.tasks.a.phase, 'failed');
});

test('T5: the failure of the last candidate is stored even though the run ends idle', async () => {
  const hub = hubWorkroom([{ after: 0, tasks: [{ ...nightTask('tsk_one', 1), active_submission_id: 'sub_one', source_message_id: 'msg_one', submissions: [{ ...nightTask('x', 1).submissions[0], id: 'sub_one' }] }] }]);
  const codes = [];
  for (let i = 0; i < 4; i++) assert.equal(await run('check', { fetch: hub.fetch, env: { ...common, ...SCHEDULE_ENV }, baseFiles: f.baseFiles, now: () => KST_IN, log: l => codes.push(l.split(' ')[1]), output: () => {} }), 0);
  assert.deepEqual(codes, ['ready', 'ready', 'nothing_to_publish', 'nothing_to_publish']);
  assert.deepEqual([hub.ledgerState.tasks.tsk_one.phase, hub.ledgerState.attempts, hub.ledgerState.recoveries, hub.ledgerState.selected], ['failed', 2, 1, undefined]);
});

// ---- The end of the opened night

const expired = () => new Response(JSON.stringify({ error: { code: 'schedule_expired' } }), { status: 404, headers: { 'content-type': 'application/json' } });
const oneRun = async (hub, mode, { env = {}, now = KST_IN, fetch = hub.fetch } = {}) => {
  const lines = [], status = await run(mode, { fetch, env: { ...common, ...SCHEDULE_ENV, ...env }, baseFiles: f.baseFiles, now: () => now, log: l => lines.push(l), output: () => {} });
  return [status, ...lines];
};

test('a scheduled run outside the window stops before it asks the hub', async () => {
  for (const mode of ['check', 'publish']) {
    const hub = f.mockHub();
    assert.deepEqual(await oneRun(hub, mode, { now: Date.parse('2026-12-31T20:48:00.000Z'), env: { APC_SCHEDULE_PHASE: mode } }), [0, 'apc-publish: schedule_outside_window']);
    assert.equal(hub.log.length, 0);
  }
});

test('a night that the owner did not open is idle and not a failure, and another 404 still fails', async () => {
  const hub = f.mockHub();
  hub.override = (m, p) => p.endsWith('/night/state') ? expired() : null;
  assert.deepEqual(await oneRun(hub, 'check'), [0, 'apc-publish: schedule_idle']);
  hub.override = (m, p) => p.endsWith('/night/state') ? new Response('{"error":{"code":"not_found"}}', { status: 404 }) : null;
  assert.deepEqual(await oneRun(hub, 'check'), [1, 'apc-publish: state_unavailable']);
});

test('a night that ends before the permit writes nothing to GitHub and does not fail the task', async () => {
  const task = { ...nightTask('tsk_one', 1), active_submission_id: 'sub_one', source_message_id: 'msg_one', submissions: [{ ...nightTask('x', 1).submissions[0], id: 'sub_one' }] };
  const hub = hubWorkroom([{ after: 0, tasks: [task] }]), gh = f.mockGithub();
  const { digest } = await check({ fetch: hub.fetch, env: { ...common, ...SCHEDULE_ENV }, baseFiles: f.baseFiles, now: () => KST_IN });
  hub.override = (m, p) => p.endsWith('/permit/reserve') ? expired() : null;
  const both = (url, init) => String(url).startsWith('https://api.github.com/') ? gh.fetch(url, init) : hub.fetch(url, init);
  assert.deepEqual(await oneRun(hub, 'publish', { fetch: both, env: { APC_SCHEDULE_PHASE: 'publish', GH_TOKEN: f.GITHUB_TOKEN, APC_DIGEST: digest, APC_TEST_RESULT: 'success' } }), [0, 'apc-publish: schedule_idle']);
  assert.deepEqual([gh.log.length, hub.posts.size, hub.ledgerState.tasks.tsk_one.phase], [0, 0, 'pending']);
});

test('readWorkroom walks pages until complete', async () => {
  const pages = [
    { after: 0, tasks: [{ id: 'a', seq: 1 }], has_more: true, next: 1 },
    { after: 1, tasks: [{ id: 'b', seq: 2 }], has_more: false }
  ];
  const hub = hubWorkroom(pages);
  const room = { read: path => hub.fetch(`https://hub.test/api/v1${path}`).then(r => r.json()) };
  const meter = { hub_reads: 0 };
  const out = await readWorkroom(room, f.config, 1, meter);
  assert.equal(out.tasks.length, 2);
  assert.equal(out.complete, true);
  assert.equal(meter.hub_reads, 2);
});