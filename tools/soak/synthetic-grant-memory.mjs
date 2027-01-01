import { verifyGithubOidcForSyntheticRedeem } from './github-jwks-verify.mjs';

const grants = new Map();
const refLocks = new Map();

export function resetSyntheticGrants() {
  grants.clear();
  refLocks.clear();
}

export function mintSyntheticGrant({ ref, digest, payload, binding }) {
  if (grants.has(ref)) throw Object.assign(new Error('grant_exists'), { code: 'grant_exists' });
  grants.set(ref, { digest, payload, binding, used: false });
}

async function withRefLock(ref, fn) {
  const prev = refLocks.get(ref) ?? Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  refLocks.set(ref, prev.then(() => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (refLocks.get(ref) === gate) refLocks.delete(ref);
  }
}

/** Runner-memory redeem (hub fa1ef4e order: OIDC → 410 → 409 → atomic consume). */
export async function redeemSyntheticGrant({ ref, digest, jwt, verifyOpts }) {
  return withRefLock(ref, async () => {
    const row = grants.get(ref);
    if (!row) return { status: 404 };
    try {
      await verifyGithubOidcForSyntheticRedeem(jwt, { ...verifyOpts, binding: row.binding });
    } catch (error) {
      if (error?.code === 'jwks_unavailable') return { status: 503 };
      return { status: 403 };
    }
    if (row.used) return { status: 410 };
    if (row.digest !== digest) return { status: 409 };
    row.used = true;
    return {
      status: 200,
      cacheControl: 'no-store',
      body: { digest: row.digest, payload: row.payload }
    };
  });
}