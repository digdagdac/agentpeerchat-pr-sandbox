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

/** Load night state from hub ledger. Missing policy or bad body → null (fail-closed). */
export async function loadLedgerState(fetch, config, env, { authHeader }) {
  const repositoryId = repoId(env);
  if (!repositoryId) return null;
  const reply = await fetch(`${config.url}/api/v1/publisher/night/state?repository_id=${repositoryId}`, {
    method: 'GET', redirect: 'error', headers: { Authorization: authHeader }
  });
  if (reply.status === 404) return isManualTransport(env) ? emptyState() : null;
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
  try {
    return parseState(await reply.text());
  } catch {
    return null;
  }
}

export async function saveLedgerState(fetch, config, env, state, { authHeader }) {
  if (!ledgerActive(env)) return;
  const repositoryId = repoId(env);
  if (!repositoryId) return;
  const reply = await fetch(`${config.url}/api/v1/publisher/night/state?repository_id=${repositoryId}`, {
    method: 'PUT', redirect: 'error',
    headers: { Authorization: authHeader, 'content-type': 'application/json' },
    body: JSON.stringify(state)
  });
  if (reply.status === 404 || reply.status === 409) throw Object.assign(new Error('state_unavailable'), { code: 'state_unavailable' });
  if (!reply.ok) throw Object.assign(new Error('hub_unavailable'), { code: 'hub_unavailable' });
}

/** One-shot test read grant (B-1 transport). No submission body in Actions outputs. */
export async function mintTestGrant(fetch, config, { digest, payload, env, authHeader }) {
  const repositoryId = repoId(env);
  const reply = await fetch(`${config.url}/api/v1/publisher/test-grants`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: authHeader, 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: repositoryId, digest, payload })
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

/** OIDC-only redeem (test-prep). Publisher room token must not work here in hub. */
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
  if (data.digest !== digest || typeof data.payload !== 'string') throw Object.assign(new Error('payload_invalid'), { code: 'payload_invalid' });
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