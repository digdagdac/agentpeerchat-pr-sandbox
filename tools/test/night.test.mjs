import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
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
const common = { ...f.config, GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) };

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
  assert.equal(status, 1);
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

test('scheduled check then publish respects duplicate cap', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-night-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const task = { ...f.mockHub().task, seq: 1, submissions: [{ id: 'sub_one', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const hub = hubWorkroom([{ after: 0, tasks: [task], has_more: false }]);
  const gh = f.mockGithub();
  const both = (url, init) => String(url).startsWith('https://api.github.com/') ? gh.fetch(url, init) : hub.fetch(url, init);
  const env = { ...common, ...SCHEDULE_ENV, APC_NIGHT_STATE_PATH: statePath };
  const ctx = phase => ({ fetch: both, env: { ...env, APC_SCHEDULE_PHASE: phase }, baseFiles: f.baseFiles, now: () => KST_IN, log: () => {}, output: () => {} });
  const digest = (await check(ctx('check'))).digest;
  assert.ok(digest);
  await publish({ ...ctx('publish'), env: { ...ctx('publish').env, GH_TOKEN: f.GITHUB_TOKEN, APC_DIGEST: digest, APC_TEST_RESULT: 'success' } });
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.published, 1);
  const lines = [];
  const status = await run('check', { ...ctx('check'), log: l => lines.push(l), output: () => {} });
  assert.equal(status, 1);
  assert.ok(lines.some(l => l.includes('nothing_to_publish') || l.includes('schedule_limit_published')));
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

test('schedule probe simulates attempt 1 outside window as outside_window', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-night-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const lines = [];
  const status = await run('schedule-probe', {
    fetch: () => { throw new Error('no network'); }, env: { ...common, ...SCHEDULE_ENV, APC_NIGHT_STATE_PATH: statePath },
    baseFiles: f.baseFiles, now: () => Date.parse('2026-12-31T06:00:00.000Z'), log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, ['apc-publish: schedule_outside_window']);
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