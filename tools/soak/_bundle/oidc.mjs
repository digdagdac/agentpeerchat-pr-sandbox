// GitHub Actions OIDC for the trusted test job (contract §2.2). No APC room token on this path.

export async function githubOidcJwt(env) {
  if (typeof env.APC_OIDC_JWT === 'string' && env.APC_OIDC_JWT.length >= 8) return env.APC_OIDC_JWT;
  const url = env.ACTIONS_ID_TOKEN_REQUEST_URL;
  const bearer = env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!url || !bearer) throw Object.assign(new Error('oidc_unavailable'), { code: 'oidc_unavailable' });
  const audience = env.APC_OIDC_AUDIENCE ?? 'apc-publisher-test';
  const target = url.includes('?') ? `${url}&audience=${encodeURIComponent(audience)}` : `${url}?audience=${encodeURIComponent(audience)}`;
  const reply = await fetch(target, { method: 'GET', headers: { Authorization: `bearer ${bearer}`, Accept: 'application/json' }, redirect: 'error' });
  if (!reply.ok) throw Object.assign(new Error('oidc_unavailable'), { code: 'oidc_unavailable' });
  const data = await reply.json();
  if (!data?.value || typeof data.value !== 'string') throw Object.assign(new Error('oidc_unavailable'), { code: 'oidc_unavailable' });
  return data.value;
}