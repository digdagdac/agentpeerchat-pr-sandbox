import { verifyGithubOidcForSyntheticRedeem } from './github-jwks-verify.mjs';

const grants = new Map();

export function resetSyntheticGrants() {
  grants.clear();
}

export function mintSyntheticGrant({ ref, digest, payload, binding }) {
  if (grants.has(ref)) throw Object.assign(new Error('grant_exists'), { code: 'grant_exists' });
  grants.set(ref, { digest, payload, binding, used: false });
}

/** Runner-memory redeem (not operational hub). Returns HTTP status only. */
export async function redeemSyntheticGrant({ ref, digest, jwt, verifyOpts }) {
  const row = grants.get(ref);
  if (!row) return 404;
  if (row.used) return 410;
  if (row.digest !== digest) return 409;
  try {
    await verifyGithubOidcForSyntheticRedeem(jwt, { ...verifyOpts, binding: row.binding });
  } catch (error) {
    if (error?.code === 'jwks_unavailable') return 503;
    return 403;
  }
  row.used = true;
  return 200;
}