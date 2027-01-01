// Regression for apc164-night-review-2.md ADV_* scenarios (B-1, B-2, B-5).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { COMPLETED_TASK_ID, emptyState, gateSchedule, markReadRetry, rollState } from '../night.mjs';
import { check, run } from '../publish.mjs';
import * as f from './fixtures.mjs';

const KST_IN = Date.parse('2026-12-31T14:00:00.000Z');
const SCHEDULE = { APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'true', APC_SCHEDULE_PHASE: 'check' };
const common = { GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID, APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config) };

test('ADV_B2_ROLLSTATE_GRAFT: PR14 graft row survives rollState', () => {
  const state = emptyState(1);
  state.tasks[COMPLETED_TASK_ID] = { phase: 'published', graft: 1 };
  rollState(state, KST_IN, 1);
  assert.equal(state.tasks[COMPLETED_TASK_ID]?.graft, 1);
});

test('ADV_B5_READ_RETRY: recovery cap increments before defer', () => {
  const state = emptyState(1);
  assert.ok(markReadRetry(state, 'tsk_x'));
  assert.equal(state.recoveries, 1);
  assert.equal(state.tasks.tsk_x.phase, 'recover');
});

test('ADV_B5_SAME_RUN: hub read failure defers instead of immediate re-attempt', async () => {
  const hub = f.mockHub();
  hub.ledgerState = { ...emptyState(1), night: '20261231', attempts: 0, published: 0, recoveries: 0 };
  let reads = 0;
  const orig = hub.fetch;
  hub.fetch = async (url, init) => {
    const path = new URL(url).pathname;
    if (path.includes('/workroom')) {
      reads += 1;
      if (reads === 1) return reply503();
    }
    return orig(url, init);
  };
  const lines = [];
  const status = await run('check', {
    fetch: hub.fetch, env: { ...common, ...SCHEDULE },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 1);
  assert.ok(lines.includes('apc-publish: hub_unavailable'));
  assert.ok(reads <= 1);
});

test('ADV_B2_MANUAL_BYPASSES_ACTIVE_NIGHT: manual publish blocked when caps at limit', async () => {
  const hub = f.mockHub();
  hub.ledgerState = { ...emptyState(1), night: '20261231', published: 3, _hubLedger: true, _stateVersion: 0 };
  const lines = [];
  const status = await run('publish', {
    fetch: hub.fetch, env: { ...common, APC_SCHEDULE_ATTEMPT: '0', APC_SCHEDULE_ENABLED: 'true', APC_DIGEST: 'a'.repeat(64), APC_TEST_RESULT: 'success', GH_TOKEN: f.GITHUB_TOKEN },
    baseFiles: f.baseFiles, now: () => KST_IN, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 1);
  assert.ok(lines.includes('apc-publish: schedule_manual_forbidden'));
});

test('ADV_B2_PUBLISH_FAIL_UNPERSISTED: publish failure persists recover/failed row', async () => {
  const hub = f.mockHub();
  const digest = (await check({
    fetch: hub.fetch, env: { ...common },
    baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {}
  })).digest;
  hub.ledgerState = {
    ...hub.ledgerState,
    night: '20261231',
    seq_floor: hub.task.seq,
    published: 0,
    attempts: 1,
    selected: { task_id: 'tsk_one', submission_id: 'sub_one', message_id: 'msg_one' },
    tasks: { ...hub.ledgerState.tasks, tsk_one: { phase: 'pending' } },
    _hubLedger: true
  };
  const gh = f.mockGithub();
  gh.override = (method, path) => {
    if (method === 'POST' && path === '/git/trees') return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
    return null;
  };
  await run('publish', {
    fetch: (u, i) => (String(u).includes('api.github.com') ? gh.fetch(u, i) : hub.fetch(u, i)),
    env: { ...common, APC_SCHEDULE_ATTEMPT: '1', APC_SCHEDULE_ENABLED: 'true', APC_SCHEDULE_PHASE: 'publish', APC_DIGEST: digest, APC_TEST_RESULT: 'success', GH_TOKEN: f.GITHUB_TOKEN },
    baseFiles: f.baseFiles, now: () => KST_IN, log: () => {}, output: () => {}
  });
  const lastPut = hub.log.filter(e => e.path === '/api/v1/publisher/night/state' && e.method === 'PUT').at(-1);
  const phase = lastPut?.body?.tasks?.tsk_one?.phase ?? hub.ledgerState.tasks.tsk_one?.phase;
  assert.ok(['recover', 'failed'].includes(phase), `expected persisted failure, got ${phase}`);
});

function reply503() {
  return new Response('{}', { status: 503, headers: { 'content-type': 'application/json' } });
}