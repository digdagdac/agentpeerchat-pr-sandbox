// GitHub Actions OIDC RS256 verify against token.actions.githubusercontent.com JWKS (hub oidc-verify parity).
const ISSUER = 'https://token.actions.githubusercontent.com';
const JWKS_META = `${ISSUER}/.well-known/openid-configuration`;
const JWKS_CACHE_MS = 3600_000;
const SHA40 = /^[0-9a-f]{40}$/;

let jwksCache = null;

function decodePart(part) {
  const pad = '='.repeat((4 - (part.length % 4)) % 4);
  return Uint8Array.from(atob(part.replaceAll('-', '+').replaceAll('_', '/') + pad), (c) => c.charCodeAt(0));
}

export function parseJwtParts(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const header = JSON.parse(new TextDecoder().decode(decodePart(parts[0])));
  const payload = JSON.parse(new TextDecoder().decode(decodePart(parts[1])));
  if (!header?.kid || header.alg !== 'RS256') throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  return {
    header, payload, signingInput: `${parts[0]}.${parts[1]}`, signature: decodePart(parts[2])
  };
}

async function fetchGithubJwks() {
  if (jwksCache && Date.now() - jwksCache.at < JWKS_CACHE_MS) return jwksCache.keys;
  const meta = await fetch(JWKS_META, { redirect: 'error' });
  if (!meta.ok) throw Object.assign(new Error('jwks_unavailable'), { code: 'jwks_unavailable' });
  const { jwks_uri: jwksUri } = await meta.json();
  const jwksRes = await fetch(jwksUri ?? `${ISSUER}/.well-known/jwks`, { redirect: 'error' });
  if (!jwksRes.ok) throw Object.assign(new Error('jwks_unavailable'), { code: 'jwks_unavailable' });
  const { keys } = await jwksRes.json();
  if (!Array.isArray(keys) || !keys.length) throw Object.assign(new Error('jwks_unavailable'), { code: 'jwks_unavailable' });
  jwksCache = { keys, at: Date.now() };
  return keys;
}

/** Cryptographic verify only; returns decoded payload. */
export async function verifyGithubJwtSignature(jwt) {
  const { header, signingInput, signature, payload } = parseJwtParts(jwt);
  const keys = await fetchGithubJwks();
  const jwk = keys.find((k) => k.kid === header.kid);
  if (!jwk) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const key = await crypto.subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['verify']);
  const ok = await crypto.subtle.verify('RSASSA-PKCS1-v1_5', key, signature, new TextEncoder().encode(signingInput));
  if (!ok) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  return payload;
}

/** Hub production claim checks (src/oidc-verify.ts verifyProductionJwt). */
export function assertProductionOidcClaims(payload, { aud, repositoryId, approvedWorkflow, binding, refAllow }) {
  const now = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || payload.exp < now) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (typeof payload.nbf === 'number' && payload.nbf > now + 60) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (payload.iss !== ISSUER) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const audClaim = payload.aud;
  const audOk = audClaim === aud || (Array.isArray(audClaim) && audClaim.includes(aud));
  if (!audOk) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (String(payload.repository_id ?? '') !== repositoryId) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const ref = refAllow ?? 'refs/heads/main';
  if (payload.ref !== ref) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const workflowRef = payload.workflow_ref;
  const jobWorkflowRef = payload.job_workflow_ref;
  if (typeof workflowRef !== 'string' || workflowRef !== approvedWorkflow) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (typeof jobWorkflowRef !== 'string' || jobWorkflowRef !== approvedWorkflow) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const sha = payload.sha;
  const jobWorkflowSha = payload.job_workflow_sha;
  if (typeof sha !== 'string' || !SHA40.test(sha) || sha !== binding.base_sha) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (typeof jobWorkflowSha !== 'string' || !SHA40.test(jobWorkflowSha) || jobWorkflowSha !== binding.base_sha) {
    throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  }
  const runId = payload.run_id;
  if (runId === undefined || runId === null || runId === '') throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  const runAttempt = payload.run_attempt;
  const attemptOk = runAttempt === 1 || runAttempt === '1';
  if (!attemptOk) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
  if (String(runId) !== binding.bound_run_id) throw Object.assign(new Error('hub_denied'), { code: 'hub_denied' });
}

export async function verifyGithubOidcForSyntheticRedeem(jwt, opts) {
  const payload = await verifyGithubJwtSignature(jwt);
  assertProductionOidcClaims(payload, opts);
  return payload;
}

export function clearJwksCacheForTests() {
  jwksCache = null;
}