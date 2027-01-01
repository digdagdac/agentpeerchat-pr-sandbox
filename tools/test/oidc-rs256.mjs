// Local RS256 GitHub OIDC-shaped JWT for Miniflare hub tests (no APC_TEST_OIDC_STUB).
const b64url = (bytes) => Buffer.from(bytes).toString('base64url');

export async function createOidcTestKeyPair() {
  const keyPair = await crypto.subtle.generateKey(
    { name: 'RSASSA-PKCS1-v1_5', modulusLength: 2048, publicExponent: new Uint8Array([1, 0, 1]), hash: 'SHA-256' },
    true, ['sign', 'verify']
  );
  const publicJwk = await crypto.subtle.exportKey('jwk', keyPair.publicKey);
  publicJwk.kid = 'apc-test-oidc-kid';
  publicJwk.alg = 'RS256';
  publicJwk.use = 'sig';
  return { keyPair, publicJwk };
}

export function mockGithubOidcJwksFetch(publicJwk) {
  return async (input) => {
    const url = new URL(typeof input === 'string' ? input : input.url);
    if (url.hostname !== 'token.actions.githubusercontent.com') return fetch(input);
    if (url.pathname.includes('openid-configuration')) {
      return Response.json({ jwks_uri: 'https://token.actions.githubusercontent.com/.well-known/jwks' });
    }
    if (url.pathname.includes('jwks')) return Response.json({ keys: [publicJwk] });
    return new Response(null, { status: 404 });
  };
}

export async function signGithubOidcJwt(keyPair, claims) {
  const header = { alg: 'RS256', typ: 'JWT', kid: 'apc-test-oidc-kid' };
  const body = { iss: 'https://token.actions.githubusercontent.com', ...claims };
  const input = `${b64url(JSON.stringify(header))}.${b64url(JSON.stringify(body))}`;
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', keyPair.privateKey, new TextEncoder().encode(input));
  return `${input}.${b64url(new Uint8Array(sig))}`;
}