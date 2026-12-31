// Repro scenarios from apc164-night-review-1.md (B1–B6).
import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  NIGHT_ATTEMPTS_MAX, NIGHT_RECOVERY_MAX, emptyState, gateSchedulePublish,
  loadState, markReadRetry, rankCandidates, scheduledFailure
} from '../night.mjs';
import { assertTaskEligible, check, run } from '../publish.mjs';
import * as f from './fixtures.mjs';

const root = fileURLToPath(new URL('../../', import.meta.url));
const yml = readFileSync(join(root, '.github/workflows/apc-publish.yml'), 'utf8');
const SCHEDULE_ENV = { APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'true', APC_SCHEDULE_PHASE: 'check' };
const KST_IN = Date.parse('2026-12-31T14:00:00.000Z');
const common = { GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) };

test('B_CACHE_COLLISION: check and publish use different cache save keys', () => {
  assert.match(yml, /apc-night-state-\$\{\{ github\.repository_id \}\}-\$\{\{ github\.run_id \}\}-check/);
  assert.match(yml, /apc-night-state-\$\{\{ github\.repository_id \}\}-\$\{\{ github\.run_id \}\}-publish/);
  assert.doesNotMatch(yml, /Save night publish state\n        if: always\(\)/);
});

test('C_CORRUPT_FAIL_CLOSED: corrupt state file blocks scheduled check', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-adv-'));
  const path = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path, '{not json');
  const lines = [];
  const status = await run('check', {
    fetch: () => { throw new Error('no hub'); }, env: { ...common, ...SCHEDULE_ENV, APC_NIGHT_STATE_PATH: path },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 1);
  assert.deepEqual(lines, ['apc-publish: state_corrupt']);
  assert.equal(loadState(path, { failClosed: false }).v, 1);
});

test('D1_FAILED_BLOCKS_NEXT: failed task does not win on the next pick', () => {
  const state = emptyState(1);
  state.tasks.tsk_bad = { phase: 'failed', last_code: 'submission_format' };
  const good = { ...f.mockHub().task, id: 'tsk_good', seq: 2, active_submission_id: 'sub_g', source_message_id: 'msg_good',
    finished_at: new Date(KST_IN - 60_000).toISOString(),
    submissions: [{ id: 'sub_g', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const bad = { ...good, id: 'tsk_bad', seq: 1, active_submission_id: 'sub_b' };
  const { chosen } = rankCandidates({ tasks: [bad, good], config: f.config, now: KST_IN, state, windowMs: 86400_000 });
  assert.equal(chosen?.task.id, 'tsk_good');
});

test('D2_NOMARKER_BLOCKS_NEXT: non-PR task is skipped and the next candidate is eligible', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-adv-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const nomarker = { ...f.mockHub().task, id: 'tsk_nomarker', seq: 1, source_message_id: 'msg_nm', active_submission_id: 'sub_nm',
    message: { content: 'plain work without marker' }, finished_at: new Date(KST_IN - 120_000).toISOString(),
    submissions: [{ id: 'sub_nm', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const good = { ...f.mockHub().task, id: 'tsk_good', seq: 2, source_message_id: 'msg_good', active_submission_id: 'sub_good', finished_at: new Date(KST_IN - 60_000).toISOString(),
    submissions: [{ id: 'sub_good', attempt: 1, author_id: f.config.author, recorded_by: null, review_status: 'approved', reviewed_by: f.config.reviewer, summary: f.answer() }] };
  const hub = f.mockHub();
  const pages = [{ after: 0, tasks: [nomarker, good], has_more: false }];
  const orig = hub.fetch;
  hub.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.includes('/workroom')) {
      return new Response(JSON.stringify({ tasks: pages[0].tasks, tasks_has_more: false, lead: { principal_id: 'agt_lead', delegated_policy: { remaining: 1 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === `/api/v1/messages/${nomarker.source_message_id}`) {
      return new Response(JSON.stringify({ message: { ...nomarker, type: 'text', sender_id: f.config.owner, thread_id: f.config.room, content: 'plain work without marker line' } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    if (path === `/api/v1/messages/${good.source_message_id}`) {
      return orig(url, init);
    }
    return orig(url, init);
  };
  const env = { ...common, ...SCHEDULE_ENV, APC_NIGHT_STATE_PATH: statePath };
  const digest = (await check({ fetch: hub.fetch, env, baseFiles: f.baseFiles, now: () => KST_IN, log: () => {}, output: () => {} })).digest;
  assert.ok(digest);
  const state = JSON.parse(await readFile(statePath, 'utf8'));
  assert.equal(state.tasks.tsk_nomarker.phase, 'skipped');
});

test('E_PUBLISH_BYPASSES_RECHECK: publish refuses cancelled or expired tasks', () => {
  const now = KST_IN;
  const task = { ...f.mockHub().task, status: 'cancelled', guarded: 0, finished_at: new Date(now - 48 * 3600_000).toISOString() };
  assert.throws(() => assertTaskEligible(task, f.config, now), err => err.code === 'not_approved');
});

test('G1_24TH_ATTEMPT_SELF_BLOCK: publish gate allows the 24th leg after check charged the attempt', () => {
  const state = emptyState(1);
  state.night = '20261231';
  state.attempts = NIGHT_ATTEMPTS_MAX;
  state.selected = { task_id: 'tsk_one', submission_id: 'sub_one', message_id: 'msg_one' };
  const gate = gateSchedulePublish(state, SCHEDULE_ENV, KST_IN);
  assert.equal(gate.mode, 'schedule');
});

test('G2_DISABLED_WRITES_AND_FAILS: disabled schedule exits 0 without hub IO', async () => {
  const hub = f.mockHub();
  const lines = [];
  const status = await run('check', {
    fetch: hub.fetch, env: { ...common, APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'false' },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, ['apc-publish: schedule_idle']);
  assert.equal(hub.log.length, 0);
});

test('G3_EMPTY_SCHEDULE_FAILS: empty night room exits 0 with nothing_to_publish', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'apc-adv-'));
  const statePath = join(dir, 'state.json');
  t.after(() => rm(dir, { recursive: true, force: true }));
  const hub = f.mockHub({ tasks: [] });
  const orig = hub.fetch;
  hub.fetch = async (url, init) => {
    if (new URL(url).pathname.includes('/workroom')) {
      return new Response(JSON.stringify({ tasks: [], tasks_has_more: false, lead: { principal_id: 'agt_lead', delegated_policy: { remaining: 1 } } }), { status: 200, headers: { 'content-type': 'application/json' } });
    }
    return orig(url, init);
  };
  const lines = [];
  const status = await run('check', {
    fetch: hub.fetch, env: { ...common, ...SCHEDULE_ENV, APC_NIGHT_STATE_PATH: statePath },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 0);
  assert.deepEqual(lines, ['apc-publish: nothing_to_publish']);
});

test('B5 markReadRetry and recovery cap', () => {
  const state = emptyState(1);
  assert.ok(markReadRetry(state, 'tsk_a'));
  assert.ok(!markReadRetry(state, 'tsk_a'));
  state.recoveries = NIGHT_RECOVERY_MAX;
  scheduledFailure(state, 'tsk_b', 'hub_unavailable');
  assert.equal(state.tasks.tsk_b.phase, 'failed');
});

test('B1_DEFERRED: test job still exposes APC_PAYLOAD in env until designer transfer contract', () => {
  assert.match(yml, /APC_PAYLOAD: \$\{\{ needs\.check\.outputs\.payload \}\}/);
});