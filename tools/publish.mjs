// Turns one approved room submission into one draft pull request. See tools/README.md.
// Every string from the room is untrusted. Logs carry one code from REASONS or STATES and nothing else.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  confirmPublishPermit, hubLedgerOpen, ledgerActive, loadLedgerState, loadNightCaps,
  claimTestGrantRun, mintTestGrant, redeemTestGrant, redeemTestGrantOidc, reservePublishPermit, saveLedgerState, uncertainPublishPermit
} from './ledger.mjs';
import { githubOidcJwt } from './oidc.mjs';
import { needIsolation, spawnIsolatedTest } from './isolation.mjs';
import {
  NIGHT_PUBLISH_MAX, SCHEDULE_OK_EXIT, assertLead, emptyState, gateSchedule, gateSchedulePublish,
  notePublished, noteSkipped, readWorkroom, scheduleAttempt, scheduleEnabled,
  scheduledFailure, selectScheduled, taskRow, undoScheduledAttempt
} from './night.mjs';

const REPO = 'digdagdac/agentpeerchat-pr-sandbox', REPO_ID = 1512495837, MAIN = 'refs/heads/main';
const API = 'https://api.github.com', BOT_ID = 41898282;   // github-actions[bot]
const KIND = 'grok-duet-auto', WINDOW = 24 * 3600_000;
const SRC = 'src/sum.mjs', SPEC = 'test/sum.test.mjs', PATHS = [SRC, SPEC];
const TITLE = 'Update sum from an approved room task';
const BODY = 'Opened by apc-publish from a submission that a second agent approved.\n\nThe code was written by a model. Review it before you merge. The required check starts after "Approve workflows to run".';

// true: tell the owner in the room. Everything else is only a log line.
export const REASONS = {
  marker_invalid: true, base_stale: true, base_mismatch: true,
  submission_missing: true, submission_author: true, not_approved: true, submission_oversize: true, submission_format: true, duplicate_key: true,
  path_not_allowed: true, content_characters: true, content_empty: true, content_forbidden: true, import_not_allowed: true, no_change: true,
  tests_failed: true, conflict: true, pr_forbidden: true,
  content_changed: false, source_not_owner: false, wrong_context: false, config_invalid: false, wrong_identity: false, payload_invalid: false, nothing_to_publish: false,
  hub_denied: false, hub_unavailable: false, reply_limited: false, reply_conflict: false, github_denied: false, github_unavailable: false, internal_error: false,
  schedule_idle: false, schedule_outside_window: false, schedule_limit_attempts: false, schedule_limit_published: false, schedule_deferred: false,
  state_corrupt: false, state_unavailable: false, oidc_unavailable: false, schedule_manual_forbidden: false, isolation_unavailable: false
};
const STATES = ['ready', 'tests_passed', 'isolated_passed', 'published'];

class Stop extends Error {
  constructor(code) { super(code); this.code = code; }
}
const stop = code => { throw new Stop(code); };
const need = (ok, code) => { if (!ok) stop(code); };
const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const exact = (value, keys) => plain(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
const isSha = value => typeof value === 'string' && /^[0-9a-f]{40}$/.test(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
const sha256 = value => createHash('sha256').update(value).digest('hex');
const ordered = files => PATHS.filter(path => Object.hasOwn(files, path)).map(path => [path, files[path]]);

// ---- What the room may ask for

export function parseMarker(content) {
  if (typeof content !== 'string' || !content.includes('APC-PR')) return null;
  const found = content.split(/\r?\n/).filter(line => line.includes('APC-PR'));
  const match = found.length === 1 && /^APC-PR base=([0-9a-f]{40})$/.exec(found[0]);
  return match ? match[1] : stop('marker_invalid');
}

// A filter for mistakes and plain tricks. It does not contain code; the job boundaries do.
const FORBIDDEN = [
  /-----BEGIN |github_pat_|gh[pousr]_|sk-|bearer\s|https?:|\$\{|::|##\[|\\[ux]/i,
  /\b(?:process|require|exec|eval|fetch|globalThis|spawn|token|secret|password|authorization|constructor)\b/i,
  /\bFunction\b/
];
const IMPORT = /^import (?:[A-Za-z_$][\w$]*|\{[\w$, ]+\}) from (?:'node:assert\/strict'|"node:assert\/strict"|'node:test'|"node:test"|'\.\.\/src\/sum\.mjs'|"\.\.\/src\/sum\.mjs");?$/;

function cleanContent(path, raw) {
  let content = raw.replace(/\r\n?/g, '\n');
  need(/^[\x20-\x7e\n\t]*$/.test(content), 'content_characters');
  need(content.trim(), 'content_empty');
  if (!content.endsWith('\n')) content += '\n';
  const rest = content.split('\n').filter(line => path !== SPEC || !IMPORT.test(line)).join('\n');
  need(!/\bimport\b|\bfrom\s*['"`]/.test(rest), 'import_not_allowed');
  need(!FORBIDDEN.some(rule => rule.test(content)), 'content_forbidden');
  return content;
}

export function parseSubmission(summary, baseFiles) {
  need(typeof summary === 'string', 'submission_format');
  need(summary.length <= 4000, 'submission_oversize');
  let value;
  try { value = JSON.parse(summary); } catch { stop('submission_format'); }
  need(exact(value, ['apc_pr', 'base', 'files']) && value.apc_pr === 1 && isSha(value.base) && plain(value.files), 'submission_format');
  const names = Object.keys(value.files);
  need(names.length && names.every(name => typeof value.files[name] === 'string'), 'submission_format');
  // JSON.parse keeps the last of two equal keys. Every key in the text must be one that survived.
  const keys = [...summary.matchAll(/"(?:[^"\\]|\\.)*"\s*(:?)/gs)].filter(match => match[1]).length;
  need(keys === 3 + names.length, 'duplicate_key');
  need(names.every(name => PATHS.includes(name)), 'path_not_allowed');
  const files = Object.fromEntries(ordered(value.files).map(([path, raw]) => [path, cleanContent(path, raw)]));
  need(ordered(files).some(([path, content]) => content !== baseFiles[path]), 'no_change');
  return { base: value.base, files };
}

// ---- Servers

async function call(fetch, url, { method = 'GET', headers, body, trouble }) {
  try {
    const response = await fetch(url, { method, redirect: 'error', signal: AbortSignal.timeout(20_000),
      headers: { Accept: 'application/json', 'User-Agent': 'apc-publish', ...headers, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }) });
    const chunks = [];
    let size = 0;
    for await (const chunk of response.body ?? []) { size += chunk.length; need(size <= 8_000_000, trouble); chunks.push(chunk); }
    if (!response.ok) return { status: response.status };
    const data = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    need(data !== null && typeof data === 'object', trouble);
    return { status: response.status, data };
  } catch { return stop(trouble); }
}

function contextOk(env) {
  need(env.GITHUB_REPOSITORY === REPO && env.GITHUB_REPOSITORY_ID === String(REPO_ID) && env.GITHUB_REF === MAIN && isSha(env.GITHUB_SHA), 'wrong_context');
}

function hubUrl(env) {
  if (typeof env.APC_HUB_URL === 'string' && env.APC_HUB_URL.startsWith('https://')) return env.APC_HUB_URL.replace(/\/$/, '');
  try {
    const config = JSON.parse(env.APC_CONFIG);
    const url = new URL(config.url);
    need(url.protocol === 'https:', 'config_invalid');
    return url.origin;
  } catch { stop('config_invalid'); }
}

function settings(env) {
  contextOk(env);
  let config, url;
  try { config = JSON.parse(env.APC_CONFIG); url = new URL(config.url); } catch { stop('config_invalid'); }
  need(exact(config, ['url', 'room', 'owner', 'author', 'reviewer']) && url.protocol === 'https:' && url.origin === config.url, 'config_invalid');
  const people = [config.owner, config.author, config.reviewer];
  need([config.room, ...people].every(isId) && new Set(people).size === 3, 'config_invalid');
  need(typeof env.APC_TOKEN === 'string' && /^[\x21-\x7e]{16,200}$/.test(env.APC_TOKEN), 'config_invalid');
  return config;
}

function roomClient({ fetch, env }, config) {
  const send = async (path, options = {}) => {
    const reply = await call(fetch, `${config.url}/api/v1${path}`, { trouble: 'hub_unavailable', ...options, headers: { Authorization: `Bearer ${env.APC_TOKEN}`, ...options.headers } });
    need(![401, 403].includes(reply.status), 'hub_denied');
    return reply;
  };
  return {
    async read(path) { const { status, data } = await send(path); need(status === 200, 'hub_unavailable'); return data; },
    // Naming the owner keeps the message out of every agent's inbox, so it wakes nobody.
    async reply(source, key, content) {
      const { status } = await send('/messages', { method: 'POST', headers: { 'Idempotency-Key': key },
        body: { thread_id: config.room, type: 'text', content, reply_to: source, mentions: [config.owner] } });
      need(status !== 429, 'reply_limited'); need(status !== 409, 'reply_conflict'); need([200, 201].includes(status), 'hub_unavailable');
    }
  };
}

// ---- The request, read the same way by check and publish

function authHeader(env) {
  return `Bearer ${env.APC_TOKEN}`;
}

function taskEligible(task, config, now) {
  return plain(task) && task.room_id === config.room && task.kind === KIND && task.guarded === 1 && task.status === 'done' &&
    task.assignee_id === config.author && task.reviewer_id === config.reviewer && Number.isSafeInteger(task.seq) && task.seq > 0 &&
    [task.id, task.source_message_id, task.active_submission_id].every(isId) &&
    now - Date.parse(task.finished_at) <= WINDOW && now - Date.parse(task.finished_at) >= -300_000;
}

function assertTaskEligible(task, config, now) {
  need(taskEligible(task, config, now), 'not_approved');
}

function manualCandidates(items, config, now) {
  return items.filter(task => taskEligible(task, config, now)).sort((a, b) => b.seq - a.seq);
}

async function tryTask(ctx, config, room, task, message, action, { state, scheduled, permitPublish = false }) {
  need(plain(message), 'hub_unavailable');
  const hasMarker = JSON.stringify(message.content ?? null).includes('APC-PR');
  if (!hasMarker) {
    if (scheduled && state) noteSkipped(state, task.id);
    return null;
  }
  let permitId = null;
  try {
    need(message.id === task.source_message_id && message.thread_id === config.room && message.sender_id === config.owner && message.type === 'text' && message.reply_to == null, 'source_not_owner');
    const request = await validate(ctx, config, room, task, message);
    if (permitPublish && state && (ledgerActive(ctx.env) || hubLedgerOpen(state))) {
      const reserved = await reservePublishPermit(ctx.fetch, config, ctx.env, {
        task_id: task.id, submission_id: task.active_submission_id, digest: request.digest, base_sha: request.base
      }, { authHeader: authHeader(ctx.env) });
      permitId = reserved.permit_id;
      if (Number.isInteger(reserved.published)) state.published = reserved.published;
      if (Number.isInteger(reserved.state_version)) state._stateVersion = reserved.state_version;
    }
    const result = await action(request);
    if (permitId) await confirmPublishPermit(ctx.fetch, config, ctx.env, permitId, { authHeader: authHeader(ctx.env) });
    if (result?.link) {
      await room.reply(message.id, `apc-pr-${task.active_submission_id}`,
        `초안 PR을 만들었습니다: ${result.link}\n과제: ${task.id}\nPR에서 "Approve workflows to run"을 눌러 검사를 시작하세요. 병합은 직접 결정합니다.`);
      if (state) notePublished(state, task.id, { skipCount: Boolean(permitId) });
    }
    return result;
  } catch (error) {
    if (permitId) {
      try { await uncertainPublishPermit(ctx.fetch, config, ctx.env, permitId, { authHeader: authHeader(ctx.env) }); } catch { /* leave uncertain */ }
    }
    const code = error instanceof Stop ? error.code : 'internal_error';
    if (state && scheduled) scheduledFailure(state, task.id, code);
    if (error instanceof Stop && REASONS[error.code]) {
      const row = state ? taskRow(state, task.id) : null;
      if (!row || !row.notified) {
        try {
          await room.reply(message.id, `apc-pr-refused-${task.active_submission_id}-${error.code}`,
            `PR을 만들지 못했습니다. 사유: ${error.code}\n과제: ${task.id}\n기준 커밋이 바뀌었으면(base_stale) 새 요청을 쓰세요. 이미 병합한 요청이면 무시해도 됩니다.`);
          if (row) row.notified = 1;
        } catch { /* reply failure leaves notified unset for a later attempt */ }
      }
    }
    throw error;
  }
}

async function loadScheduledState(ctx, config) {
  const state = await loadLedgerState(ctx.fetch, config, ctx.env, { authHeader: authHeader(ctx.env) });
  if (state === null) stop('state_unavailable');
  return state;
}

async function persistState(ctx, config, state) {
  if (ledgerActive(ctx.env) || state?._hubLedger) await saveLedgerState(ctx.fetch, config, ctx.env, state, { authHeader: authHeader(ctx.env) });
}

async function assertManualPublishAllowed(ctx, config, { publishing = false } = {}) {
  if ((scheduleAttempt(ctx.env) ?? 0) > 0) return;
  const caps = await loadNightCaps(ctx.fetch, config, ctx.env, { authHeader: authHeader(ctx.env) });
  if (!caps?.schedule_active) return;
  if (publishing) stop('schedule_manual_forbidden');
  if (caps.published >= NIGHT_PUBLISH_MAX) stop('schedule_limit_published');
}

async function withRequest(ctx, action, { manualPublish = false } = {}) {
  const config = settings(ctx.env), room = roomClient(ctx, config), now = ctx.now();
  const scheduled = (scheduleAttempt(ctx.env) ?? 0) > 0;
  let state = null;
  if (scheduled) {
    if (!scheduleEnabled(ctx.env)) stop('schedule_idle');
    state = await loadScheduledState(ctx, config);
  }
  if (scheduled) {
    const gate = ctx.env.APC_SCHEDULE_PHASE === 'publish'
      ? gateSchedulePublish(state, ctx.env, now)
      : gateSchedule(state, ctx.env, now);
    if (gate.mode === 'idle') stop(gate.code);
  }
  const { principal } = await room.read('/me');
  need(principal?.kind === 'agent' && principal.can_invite_agents === 0 && principal.can_help_owner_login === 0 &&
    ![config.owner, config.author, config.reviewer].includes(principal.id), 'wrong_identity');
  if (scheduled) {
    if (ctx.env.APC_SCHEDULE_PHASE === 'publish') {
      state.meter.hub_reads += 1;
      const workroom = await readWorkroom(room, config, state.seq_floor, state.meter);
      need(assertLead(workroom, now), 'hub_unavailable');
      const sel = state.selected;
      need(sel && isId(sel.task_id), 'nothing_to_publish');
      const task = workroom.tasks.find(t => t?.id === sel.task_id);
      need(task, 'content_changed');
      assertTaskEligible(task, config, now);
      const { message } = await room.read(`/messages/${task.source_message_id}`);
      state.meter.hub_reads += 1;
      try {
        const result = await tryTask(ctx, config, room, task, message, action, { state, scheduled: true, permitPublish: true });
        await persistState(ctx, config, state);
        return result;
      } catch (error) {
        await persistState(ctx, config, state);
        throw error;
      }
    }
    for (;;) {
      state.meter.hub_reads += 1;
      const workroom = await readWorkroom(room, config, state.seq_floor, state.meter);
      need(assertLead(workroom, now), 'hub_unavailable');
      const pick = selectScheduled(state, ctx.env, now, workroom, config);
      if (pick.mode === 'idle') stop(pick.code);
      const task = pick.task;
      const { message } = await room.read(`/messages/${task.source_message_id}`);
      state.meter.hub_reads += 1;
      try {
        const result = await tryTask(ctx, config, room, task, message, action, { state, scheduled: true });
        if (result === null) { undoScheduledAttempt(state); continue; }
        await persistState(ctx, config, state);
        return result;
      } catch (error) {
        await persistState(ctx, config, state);
        const row = state.tasks[task.id];
        if (error instanceof Stop && row?.phase === 'recover') stop('schedule_deferred');
        if (error instanceof Stop && row && ['failed', 'skipped'].includes(row.phase)) continue;
        throw error;
      }
    }
  }
  const { items } = await room.read(`/threads/${config.room}/tasks`);
  need(Array.isArray(items), 'hub_unavailable');
  if (!scheduled) await assertManualPublishAllowed(ctx, config, { publishing: manualPublish });
  for (const task of manualCandidates(items, config, now)) {
    const { message } = await room.read(`/messages/${task.source_message_id}`);
    const result = await tryTask(ctx, config, room, task, message, action, { state: null, scheduled: false });
    if (result) return result;
  }
  return null;
}

async function validate({ env, baseFiles, now: nowFn }, config, room, task, message) {
  assertTaskEligible(task, config, nowFn());
  need(parseMarker(message.content) === env.GITHUB_SHA, 'base_stale');
  const { tasks } = await room.read(`/threads/${config.room}/workroom?task_after=${task.seq - 1}`);
  const submissions = Array.isArray(tasks) && tasks.find(item => item?.id === task.id)?.submissions;
  const submission = Array.isArray(submissions) && submissions.find(item => item?.id === task.active_submission_id);
  need(submission && submission.attempt === task.attempt, 'submission_missing');
  need(submission.author_id === config.author && submission.recorded_by == null, 'submission_author');
  need(submission.review_status === 'approved' && submission.reviewed_by === config.reviewer, 'not_approved');
  const { base, files } = parseSubmission(submission.summary, baseFiles);
  need(base === env.GITHUB_SHA, 'base_mismatch');
  return { base, files, id: submission.id, digest: sha256(JSON.stringify([submission.id, base, ordered(files)])), task_id: task.id };
}

export { validate, assertTaskEligible, taskEligible };

export async function check(ctx) {
  return withRequest(ctx, async ({ files, digest }) => {
    const payload = Buffer.from(JSON.stringify(files)).toString('base64');
    const config = settings(ctx.env);
    const testRef = await mintTestGrant(ctx.fetch, config, { digest, payload, env: ctx.env, authHeader: authHeader(ctx.env) });
    return { digest, testRef };
  });
}

// ---- The test job: no credential, and its only result is pass or fail

const ISOLATION_GUARD = pathToFileURL(fileURLToPath(new URL('./isolation-guard.mjs', import.meta.url))).href;

function suite(dir, timeout) {
  const env = Object.fromEntries(['PATH', 'HOME', 'SystemRoot'].filter(name => process.env[name]).map(name => [name, process.env[name]]));
  env.APC_ISOLATION_ROOT = dir;
  const child = spawnSync(process.execPath, ['--import', ISOLATION_GUARD, '--test', '--test-reporter=tap', `--test-timeout=${timeout}`, SPEC],
    { cwd: dir, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: timeout + 5000, killSignal: 'SIGKILL', maxBuffer: 4_000_000 });
  const end = /# tests (\d+)\n# suites \d+\n# pass (\d+)\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0\n# duration_ms [\d.]+\n*$/.exec((child.stdout ?? '').replaceAll('\r\n', '\n'));
  need(child.status === 0 && !child.error && end && end[1] === end[2], 'tests_failed');
  return Number(end[1]);
}

function ensureStaging(env) {
  const dir = env.APC_TEST_STAGING_DIR ?? mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-test-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  return dir;
}

export async function testPrep(ctx) {
  contextOk(ctx.env);
  need(typeof ctx.env.APC_TEST_REF === 'string' && ctx.env.APC_TEST_REF.length && typeof ctx.env.APC_DIGEST === 'string' && /^[0-9a-f]{64}$/.test(ctx.env.APC_DIGEST), 'payload_invalid');
  need(typeof ctx.env.GITHUB_RUN_ID === 'string' && ctx.env.GITHUB_RUN_ID.length, 'wrong_context');
  need(!ctx.env.APC_TOKEN && !ctx.env.GH_TOKEN, 'config_invalid');
  const jwt = await githubOidcJwt(ctx.env);
  const hub = hubUrl(ctx.env);
  const claimSecret = await redeemTestGrantOidc(ctx.fetch, hub, {
    ref: ctx.env.APC_TEST_REF, digest: ctx.env.APC_DIGEST, env: ctx.env, oidcJwt: jwt
  });
  ctx.output?.({ test_claim_secret: claimSecret });
  return 'oidc_verified';
}

export async function testRun(ctx) {
  need(typeof ctx.env.APC_TEST_REF === 'string' && ctx.env.APC_TEST_REF.length, 'payload_invalid');
  need(typeof ctx.env.APC_DIGEST === 'string' && /^[0-9a-f]{64}$/.test(ctx.env.APC_DIGEST), 'payload_invalid');
  need(typeof ctx.env.APC_TEST_CLAIM_SECRET === 'string' && ctx.env.APC_TEST_CLAIM_SECRET.length >= 16, 'payload_invalid');
  need(typeof hubUrl(ctx.env) === 'string', 'config_invalid');
  need(!ctx.env.APC_TOKEN && !ctx.env.APC_CONFIG, 'config_invalid');
  const hub = hubUrl(ctx.env);
  const payload = await claimTestGrantRun(ctx.fetch, hub, {
    ref: ctx.env.APC_TEST_REF, digest: ctx.env.APC_DIGEST, env: ctx.env, claimSecret: ctx.env.APC_TEST_CLAIM_SECRET
  });
  const dir = mkdtempSync(join(ctx.env.RUNNER_TEMP || tmpdir(), 'apc-test-run-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    const stdinBody = JSON.stringify({
      digest: ctx.env.APC_DIGEST,
      payload,
      baseFiles: Buffer.from(JSON.stringify(ctx.baseFiles)).toString('base64')
    });
    const child = spawnIsolatedTest({ dir, payload: stdinBody, env: ctx.env, timeout: 60_000 });
    needIsolation(child);
    need(child.status === 0 && !child.error, 'tests_failed');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  return 'isolated_passed';
}

export function runTests({ dir, payload, timeout = 30_000 }) { // payload is base64 JSON of allowed files only
  let files;
  try { files = JSON.parse(Buffer.from(payload, 'base64').toString('utf8')); } catch { stop('payload_invalid'); }
  need(plain(files) && Object.keys(files).length && Object.entries(files).every(([path, content]) => PATHS.includes(path) && typeof content === 'string'), 'payload_invalid');
  const before = suite(dir, timeout);
  for (const [path, content] of ordered(files)) writeFileSync(join(dir, path), content);
  need(suite(dir, timeout) >= before, 'tests_failed');
}

// ---- The publish job

export async function publish(ctx) {
  const result = await withRequest(ctx, async request => {
    need(request.digest === ctx.env.APC_DIGEST, 'content_changed');
    need(ctx.env.APC_TEST_RESULT === 'success', 'tests_failed');
    return { link: `https://github.com/${REPO}/pull/${await draft(ctx, request)}` };
  }, { manualPublish: true });
  need(result, 'nothing_to_publish');
  return 'published';
}

async function draft({ fetch, env }, { base, files, id }) {
  const github = async (method, path, body, missing) => {
    const { status, data } = await call(fetch, `${API}/repos/${REPO}${path}`, { method, body, trouble: 'github_unavailable',
      headers: { Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', Authorization: `Bearer ${env.GH_TOKEN}` } });
    if (status === 404 && missing) return null;
    need(status !== 403 || path !== '/pulls' || method !== 'POST', 'pr_forbidden');
    need(![401, 403].includes(status), 'github_denied');
    need(status === (method === 'POST' ? 201 : 200), 'github_unavailable');
    return data;
  };
  const mainIsBase = async () => need((await github('GET', '/git/ref/heads/main')).object?.sha === base, 'base_stale');
  const branch = `apc/${sha256(id).slice(0, 12)}`;

  await mainIsBase();
  const existing = await github('GET', `/git/ref/heads/${branch}`, undefined, true);
  const baseTree = (await github('GET', `/git/commits/${base}`)).tree?.sha;
  need(isSha(baseTree), 'github_unavailable');
  // Trees are addressed by content, so writing the same one again gives the hash to compare with.
  const tree = await github('POST', '/git/trees', { base_tree: baseTree, tree: ordered(files).map(([path, content]) => ({ path, mode: '100644', type: 'blob', content })) });
  need(isSha(tree.sha), 'github_unavailable');
  let head = existing?.object?.sha;
  if (existing) {
    need(isSha(head), 'conflict');
    const commit = await github('GET', `/git/commits/${head}`);
    need(commit.tree?.sha === tree.sha && commit.parents?.length === 1 && commit.parents[0].sha === base, 'conflict');
  } else {
    head = (await github('POST', '/git/commits', { message: TITLE, tree: tree.sha, parents: [base] })).sha;
    need(isSha(head), 'github_unavailable');
    await mainIsBase();
    await github('POST', '/git/refs', { ref: `refs/heads/${branch}`, sha: head });
  }
  const pulls = await github('GET', `/pulls?state=all&per_page=100&head=${REPO.split('/')[0]}:${branch}`);
  need(Array.isArray(pulls) && pulls.length <= 1, 'conflict');
  if (!pulls.length) await mainIsBase();
  const pull = pulls[0] ?? await github('POST', '/pulls', { title: TITLE, body: BODY, head: branch, base: 'main', draft: true });
  need(Number.isSafeInteger(pull.number) && pull.number > 0 && pull.user?.id === BOT_ID && pull.head?.sha === head && pull.head.ref === branch && pull.head.repo?.id === REPO_ID &&
    pull.base?.ref === 'main' && pull.base.repo?.id === REPO_ID, 'conflict');
  return pull.number;
}

// ---- Entry

export async function run(mode, ctx) {
  let code, status = 0;
  try {
    if (mode === 'check') {
      const result = await check(ctx);
      if (result) ctx.output(result);
      code = result ? 'ready' : 'nothing_to_publish';
    } else if (mode === 'test-prep') {
      await testPrep(ctx);
      code = 'ready';
    } else if (mode === 'test-run') {
      code = await testRun(ctx);
    } else if (mode === 'test') {
      need(ctx.env.APC_ALLOW_LEGACY_TEST === '1', 'config_invalid');
      const config = settings(ctx.env);
      need(typeof ctx.env.APC_TEST_REF === 'string' && ctx.env.APC_TEST_REF.length && typeof ctx.env.APC_DIGEST === 'string' && /^[0-9a-f]{64}$/.test(ctx.env.APC_DIGEST), 'payload_invalid');
      const payload = await redeemTestGrant(ctx.fetch, config, { ref: ctx.env.APC_TEST_REF, digest: ctx.env.APC_DIGEST, authHeader: authHeader(ctx.env) });
      runTests({ dir: ctx.dir, payload });
      code = 'tests_passed';
    }
    else if (mode === 'publish') code = await publish(ctx);
    else if (mode === 'schedule-probe') {
      const config = settings(ctx.env);
      const state = ledgerActive(ctx.env) ? await loadScheduledState(ctx, config) : emptyState();
      const gate = gateSchedule(state, ctx.env, ctx.now());
      code = gate.code ?? 'schedule_idle';
      if (ledgerActive(ctx.env)) await persistState(ctx, config, state);
    } else stop('internal_error');
  } catch (error) {
    const fromHub = error?.code && Object.hasOwn(REASONS, error.code);
    code = error instanceof Stop ? error.code : fromHub ? error.code : 'internal_error';
    const scheduled = (scheduleAttempt(ctx.env) ?? 0) > 0;
    status = scheduled && SCHEDULE_OK_EXIT.has(code) ? 0 : 1;
  }
  ctx.log(`apc-publish: ${Object.hasOwn(REASONS, code) || STATES.includes(code) ? code : 'internal_error'}`);
  return status;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dir = process.cwd();
  process.exitCode = await run(process.argv[2], {
    dir, fetch, env: process.env, now: Date.now, log: line => console.log(line),
    baseFiles: Object.fromEntries(PATHS.map(path => [path, readFileSync(join(dir, path), 'utf8')])),
    output: out => {
      if (!process.env.GITHUB_OUTPUT) return;
      if (out.digest) appendFileSync(process.env.GITHUB_OUTPUT, `digest=${out.digest}\ntest_ref=${out.testRef}\n`);
      if (out.test_claim_secret) appendFileSync(process.env.GITHUB_OUTPUT, `test_claim_secret=${out.test_claim_secret}\n`);
      if (out.stagingDir) appendFileSync(process.env.GITHUB_OUTPUT, `staging_dir=${out.stagingDir}\n`);
    }
  });
}
