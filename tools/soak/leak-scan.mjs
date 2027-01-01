// Fail soak if forbidden patterns appear in captured log text (no JWT/payload/secrets).
const FORBIDDEN = [
  /APC_PUBLISHER_TOKEN/i,
  /APC_CONFIG/i,
  /\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\./,
  /claim_secret/i,
  /APC_TEST_CLAIM_SECRET/i,
  /apc164-synthetic-soak-v1/, // payload marker must not appear in job logs
];

export function leakScan(text) {
  const hits = FORBIDDEN.filter(re => re.test(text)).map(re => String(re));
  return { ok: hits.length === 0, hits };
}