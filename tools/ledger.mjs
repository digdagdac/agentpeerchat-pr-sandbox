// Hub D1 publisher ledger (contract: night-publish-state-transport-contract.md). Fail-closed when unavailable.
import { randomBytes } from 'node:crypto';
import { emptyState, parseState, scheduleAttempt, scheduleEnabled } from './night.mjs';

const manualGrants = new Map();

export function ledgerActive(env) {
  return (scheduleAttempt(env) ?? 0) > 0 && scheduleEnabled(env);
}

function repoId(env) {
  const id = env.GITHUB_REPOSITORY_ID;
  return typeof id === 'string' && id.length ? id : null;
}

function isManualTransport(env) {
  return !ledgerActive(env);
}

/** The hub opens one night at a time. A run after that night has nothing to do, and that is not a failure. */
async function stopIfExpired(reply) {
  if (reply.status !== 404) return;
  const data = await reply.json().catch(() => null);
  if (data?.error?.code === 'schedule_expired') throw Object.assign(new Error('schedule_idle'), { code: 'schedule_idle' });
}

/** Load night state from hub ledger. Missing policy or bad body → null (fail-closed). */
export async function loadLedgerState(fetch, config, env, { authHeader }) {
  const repositoryId = repoId(env);
  if (!repositoryId) return null;
  const reply = await fetch(`${config.url}/api/v1/publisher/night/state?repository_id=${repositoryId}`, {
    method: 'GET', redirect: 'error', headers: { Authorization: authHeader }
  });
  await stopIfExpired(reply);
  if (reply.status === 404) return ledgerActive(env) ? null : emptyState();
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  try {
    const data = parseState(await reply.text());
    if (data) data._hubLedger = true;
    const ver = reply.headers.get('X-State-Version') ?? reply.headers.get('x-state-version');
    if (data && ver && /^\d+$/.test(ver)) data._stateVersion = Number(ver);
    return data;
  } catch {
    return null;
  }
}

export async function saveLedgerState(fetch, config, env, state, { authHeader }) {
  if (!ledgerActive(env) && !state?._hubLedger) return;
  const repositoryId = repoId(env);
  if (!repositoryId) return;
  const headers = { Authorization: authHeader, 'content-type': 'application/json' };
  headers['If-Match'] = String(Number.isInteger(state._stateVersion) ? state._stateVersion : 0);
  const reply = await fetch(`${config.url}/api/v1/publisher/night/state?repository_id=${repositoryId}`, {
    method: 'PUT', redirect: 'error', headers,
    body: JSON.stringify(state, (k, v) => (k.startsWith('_') ? undefined : v))
  });
  await stopIfExpired(reply);
  if (reply.status === 404 || reply.status === 409) throw Object.assign(new Error('state_unavailable'), { code: 'state_unavailable' });
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  if (Number.isInteger(state._stateVersion)) state._stateVersion += 1;
}

export async function loadNightCaps(fetch, config, env, { authHeader }) {
  const repositoryId = repoId(env);
  if (!repositoryId) return null;
  const reply = await fetch(`${config.url}/api/v1/publisher/night/caps?repository_id=${repositoryId}`, {
    method: 'GET', redirect: 'error', headers: { Authorization: authHeader }
  });
  if (reply.status === 404) return null;
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  return reply.json();
}

async function permitCall(fetch, config, env, path, body, { authHeader }) {
  const repositoryId = repoId(env);
  const reply = await fetch(`${config.url}/api/v1/publisher/night/permit/${path}`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: authHeader, 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: repositoryId, ...body })
  });
  await stopIfExpired(reply);
  if (reply.status === 409) throw Object.assign(new Error('state_unavailable'), { code: 'state_unavailable' });
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  return reply.json();
}

export function reservePublishPermit(fetch, config, env, fields, { authHeader }) {
  return permitCall(fetch, config, env, 'reserve', fields, { authHeader });
}
export function confirmPublishPermit(fetch, config, env, permitId, { authHeader }) {
  return permitCall(fetch, config, env, 'confirm', { permit_id: permitId }, { authHeader });
}
export function uncertainPublishPermit(fetch, config, env, permitId, { authHeader }) {
  return permitCall(fetch, config, env, 'uncertain', { permit_id: permitId }, { authHeader });
}

/** One-shot test read grant (B-1 transport). No submission body in Actions outputs. */
export async function mintTestGrant(fetch, config, { digest, payload, env, authHeader, task_id, submission_id, base_sha, bound_run_id }) {
  const repositoryId = repoId(env);
  const body = { repository_id: repositoryId, digest, payload };
  if (task_id) body.task_id = task_id;
  if (submission_id) body.submission_id = submission_id;
  if (base_sha) body.base_sha = base_sha;
  if (bound_run_id) body.bound_run_id = bound_run_id;
  const reply = await fetch(`${config.url}/api/v1/publisher/test-grants`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: authHeader, 'content-type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (reply.ok) {
    const data = await reply.json();
    if (data?.ref && typeof data.ref === 'string') return data.ref;
    throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  }
  if (reply.status === 404 && isManualTransport(env)) {
    const ref = randomBytes(16).toString('hex');
    manualGrants.set(ref, { digest, payload, used: false });
    return ref;
  }
  if (reply.status === 404) throw Object.assign(new Error('state_unavailable'), { code: 'state_unavailable' });
  throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
}

/** OIDC-only redeem: single consume, returns submission payload (contract §2.1–2.2). */
export async function redeemTestGrantOidc(fetch, hubUrl, { ref, digest, env, oidcJwt }) {
  const repositoryId = repoId(env);
  const reply = await fetch(`${hubUrl}/api/v1/publisher/test-grants/${encodeURIComponent(ref)}/redeem`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${oidcJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: repositoryId, digest })
  });
  if (reply.status === 403) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (reply.status === 409 || reply.status === 410 || reply.status === 404) throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  const data = await reply.json();
  if (data.digest !== digest || typeof data.payload !== 'string' || !data.payload.length) {
    throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
  }
  return data.payload;
}

/** Legacy publisher-token redeem (manual fallback / isolated hub mock GET). */
export async function redeemTestGrant(fetch, config, { ref, digest, authHeader }) {
  const reply = await fetch(`${config.url}/api/v1/publisher/test-grants/${encodeURIComponent(ref)}`, {
    method: 'GET', redirect: 'error', headers: { Authorization: authHeader }
  });
  if (reply.ok) {
    const data = await reply.json();
    if (data.digest !== digest || typeof data.payload !== 'string') throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
    return data.payload;
  }
  const grant = manualGrants.get(ref);
  if ((reply.status === 404 || reply.status === 410) && grant) {
    if (grant.used || grant.digest !== digest) throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
    grant.used = true;
    return grant.payload;
  }
  if (reply.status === 404 || reply.status === 410) throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
  throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
}

export { emptyState };