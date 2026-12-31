// Night schedule selection, state, and workroom paging for apc-publish. See tools/README.md.
import { readFileSync, writeFileSync } from 'node:fs';

export const STATE_VERSION = 1;
export const NIGHT_ATTEMPTS_MAX = 24;
export const NIGHT_PUBLISH_MAX = 3;
export const NIGHT_RECOVERY_MAX = 6;
export const SLOT_MINUTES = 20;
export const WINDOW_START_KST = 22 * 60 + 7;   // 22:07
export const WINDOW_END_KST = 5 * 60 + 47;     // 05:47
export const KST_OFFSET_MS = 9 * 3600_000;

export const COMPLETED_TASK_ID = 'tsk_7624da4b92904a7081e83e2c166968aa';
export const COMPLETED_REPLY_PREFIX = 'apc-pr-'; // msg_2274 is receipt for PR14 submission

const plain = value => value !== null && typeof value === 'object' && !Array.isArray(value);
const isId = value => typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);

export function kstClock(now) {
  const k = new Date(now + KST_OFFSET_MS);
  return { y: k.getUTCFullYear(), m: k.getUTCMonth(), d: k.getUTCDate(), h: k.getUTCHours(), min: k.getUTCMinutes() };
}

export function inNightWindow(now) {
  const m = kstClock(now).h * 60 + kstClock(now).min;
  return m >= WINDOW_START_KST || m <= WINDOW_END_KST;
}

/** KST calendar date (YYYYMMDD) of the night that owns this instant (night starts 22:07). */
export function nightKey(now) {
  const { y, m, d, h, min } = kstClock(now);
  const mins = h * 60 + min;
  const date = new Date(Date.UTC(y, m, d));
  if (mins <= WINDOW_END_KST) date.setUTCDate(date.getUTCDate() - 1);
  const yy = date.getUTCFullYear();
  const mm = String(date.getUTCMonth() + 1).padStart(2, '0');
  const dd = String(date.getUTCDate()).padStart(2, '0');
  return `${yy}${mm}${dd}`;
}

export function scheduleAttempt(env) {
  const raw = env.APC_SCHEDULE_ATTEMPT;
  if (raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 0 || n > NIGHT_ATTEMPTS_MAX) return null;
  return n;
}

export function scheduleEnabled(env) {
  return env.APC_SCHEDULE_ENABLED === 'true' || env.APC_SCHEDULE_ENABLED === '1';
}

export function emptyState(seqFloor = 1) {
  return { v: STATE_VERSION, night: null, attempts: 0, published: 0, recoveries: 0, seq_floor: seqFloor, selected: null, tasks: {}, meter: { hub_reads: 0, github_writes: 0 } };
}

export function loadState(path) {
  try {
    const data = JSON.parse(readFileSync(path, 'utf8'));
    if (!plain(data) || data.v !== STATE_VERSION) return emptyState();
    if (!plain(data.tasks)) data.tasks = {};
    if (!plain(data.meter)) data.meter = { hub_reads: 0, github_writes: 0 };
    return data;
  } catch {
    return emptyState();
  }
}

export function saveState(path, state) {
  writeFileSync(path, `${JSON.stringify(state)}\n`, 'utf8');
}

export function rollState(state, now, seqFloor) {
  const key = nightKey(now);
  if (state.night !== key) Object.assign(state, emptyState(seqFloor), { night: key });
  else state.night = key;
}

export function gateSchedule(state, env, now) {
  const attempt = scheduleAttempt(env);
  if (attempt === null) return { mode: 'manual' };
  if (attempt === 0) return { mode: 'idle', code: 'schedule_idle' };
  if (!scheduleEnabled(env)) return { mode: 'idle', code: 'schedule_idle' };
  if (!inNightWindow(now)) return { mode: 'idle', code: 'schedule_outside_window' };
  rollState(state, now, state.seq_floor);
  if (state.attempts >= NIGHT_ATTEMPTS_MAX) return { mode: 'idle', code: 'schedule_limit_attempts' };
  if (state.published >= NIGHT_PUBLISH_MAX && !hasRecoverable(state)) return { mode: 'idle', code: 'schedule_limit_published' };
  return { mode: 'schedule', attempt };
}

function hasRecoverable(state) {
  return Object.values(state.tasks).some(row => row?.phase === 'recover' || row?.phase === 'pending');
}

export function isFrozenCompleted(task) {
  return task?.id === COMPLETED_TASK_ID;
}

export function taskRow(state, id) {
  if (!state.tasks[id]) state.tasks[id] = { phase: 'new' };
  return state.tasks[id];
}

export async function readWorkroom(room, config, seqFloor, meter) {
  const tasks = [];
  let cursor = Math.max(0, seqFloor - 1);
  let hasMore = true;
  let lead = null;
  while (hasMore) {
    meter.hub_reads += 1;
    const page = await room.read(`/threads/${config.room}/workroom?task_after=${cursor}`);
    if (!lead && page.lead) lead = page.lead;
    const batch = Array.isArray(page.tasks) ? page.tasks : [];
    tasks.push(...batch);
    hasMore = Boolean(page.tasks_has_more);
    if (hasMore) {
      const next = page.tasks_next_cursor;
      if (!Number.isSafeInteger(next) || next <= cursor) break;
      cursor = next;
    }
  }
  return { tasks, complete: !hasMore, lead };
}

function apcTask(task, config, now) {
  return plain(task) && task.room_id === config.room && task.kind === 'grok-duet-auto' && task.guarded === 1 &&
    Number.isSafeInteger(task.seq) && task.seq >= 1 && isId(task.id) && isId(task.source_message_id) && isId(task.active_submission_id);
}

function submissionFor(task, submissions) {
  if (!Array.isArray(submissions)) return null;
  return submissions.find(s => s?.id === task.active_submission_id && s.attempt === task.attempt) ?? null;
}

export function rankCandidates({ tasks, config, now, state, windowMs }) {
  const rows = [];
  for (const task of tasks) {
    if (!apcTask(task, config, now) || isFrozenCompleted(task)) continue;
    const row = taskRow(state, task.id);
    if (row.phase === 'published' || row.phase === 'skipped') continue;
    const submission = submissionFor(task, task.submissions);
    const approved = task.status === 'done' && submission?.review_status === 'approved';
    const finished = task.finished_at ? Date.parse(task.finished_at) : NaN;
    const fresh = Number.isFinite(finished) && now - finished <= windowMs && now - finished >= -300_000;
    rows.push({ task, submission, row, approved, fresh, finished: finished || 0 });
  }
  const recover = rows.filter(r => r.row.phase === 'recover' || r.row.phase === 'pending');
  const pool = recover.length ? recover : rows.filter(r => r.approved && r.fresh);
  pool.sort((a, b) => {
    const pri = (r) => (r.row.phase === 'recover' ? 0 : r.row.phase === 'pending' ? 1 : 2);
    return pri(a) - pri(b) || a.finished - b.finished || a.task.seq - b.task.seq;
  });
  return { chosen: pool[0] ?? null, defer: false };
}

export function selectScheduled(state, env, now, workroom, config) {
  const gate = gateSchedule(state, env, now);
  if (gate.mode !== 'schedule') return gate;
  if (!workroom.complete) {
    state.deferred = true;
    return { mode: 'idle', code: 'schedule_deferred' };
  }
  state.deferred = false;
  const { chosen } = rankCandidates({ tasks: workroom.tasks, config, now, state, windowMs: 24 * 3600_000 });
  if (!chosen) return { mode: 'idle', code: 'nothing_to_publish' };
  if (!chosen.approved) return { mode: 'idle', code: 'nothing_to_publish' };
  state.selected = { task_id: chosen.task.id, submission_id: chosen.task.active_submission_id, message_id: chosen.task.source_message_id };
  chosen.row.phase = chosen.row.phase === 'recover' ? 'recover' : 'pending';
  state.attempts += 1;
  return { mode: 'schedule', attempt: gate.attempt, task: chosen.task };
}

export function notePublished(state, taskId) {
  const row = taskRow(state, taskId);
  if (row.phase !== 'published') state.published += 1;
  row.phase = 'published';
  delete state.selected;
}

export function noteFailed(state, taskId, code, { recoverable = false } = {}) {
  const row = taskRow(state, taskId);
  row.phase = recoverable ? 'recover' : 'failed';
  row.last_code = code;
  if (recoverable) {
    state.recoveries += 1;
    needRecoveryCap(state);
  }
  if (state.selected?.task_id === taskId) delete state.selected;
}

function needRecoveryCap(state) {
  if (state.recoveries > NIGHT_RECOVERY_MAX) state.recoveries = NIGHT_RECOVERY_MAX;
}

export function markReadRetry(state, taskId) {
  const row = taskRow(state, taskId);
  if (row.read_retry) return false;
  row.read_retry = 1;
  return true;
}

export function assertLead(workroom, now) {
  const lead = workroom?.lead;
  if (!lead || !isId(lead.principal_id)) return false;
  const policy = lead.delegated_policy;
  if (policy && policy.resets_at) {
    const reset = Date.parse(policy.resets_at);
    if (Number.isFinite(reset) && reset <= now) return true;
  }
  return true;
}