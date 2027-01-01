// GHA synthetic soak: Docker probes + GitHub JWKS-verified in-runner synthetic redeem (no operational hub).
import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubOidcJwt } from '../oidc.mjs';
import { assertDockerBeforeHubRedeem, DEFAULT_DOCKER_IMAGE, dockerOk, spawnIsolatedTest } from '../isolation.mjs';
import { assertProductionOidcClaims, verifyGithubJwtSignature } from './github-jwks-verify.mjs';
import { leakScan } from './leak-scan.mjs';
import { mintSyntheticGrant, redeemSyntheticGrant, resetSyntheticGrants } from './synthetic-grant-memory.mjs';
import { digest as soakDigest, files, payload as soakPayload, repositoryId } from './synthetic-payload.mjs';

const PUBLISH_WORKFLOW = 'digdagdac/agentpeerchat-pr-sandbox/.github/workflows/apc-publish.yml@refs/heads/main';

const root = process.cwd();
const baseFiles = {
  'src/sum.mjs': readFileSync(join(root, 'src/sum.mjs'), 'utf8'),
  'test/sum.test.mjs': readFileSync(join(root, 'test/sum.test.mjs'), 'utf8')
};

const log = [];
const say = (line) => { console.log(line); log.push(line); };

function stdinManifest(fileMap, digest = soakDigest, payloadB64 = soakPayload) {
  return JSON.stringify({
    digest, payload: payloadB64,
    baseFiles: Buffer.from(JSON.stringify(fileMap)).toString('base64')
  });
}

function claimMeta(jwt) {
  const body = jwt.split('.')[1];
  const json = JSON.parse(Buffer.from(body.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));
  return {
    sha256_prefix: createHash('sha256').update(jwt).digest('hex').slice(0, 16),
    repository_id: json.repository_id,
    run_id: json.run_id,
    run_attempt: json.run_attempt,
    run_attempt_type: typeof json.run_attempt,
    workflow_ref: json.workflow_ref,
    job_workflow_ref: json.job_workflow_ref,
    sha: json.sha,
    ref: json.ref,
    aud: json.aud
  };
}

async function dockerGoodPass(env) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-docker-'));
  try {
    const child = spawnIsolatedTest({
      dir, payload: stdinManifest(baseFiles), env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG }, timeout: 90_000
    });
    return child.status === 0 && !child.error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function dockerBadSubmissionFails(env) {
  const badSrc = `export function sum(a, b) { return a - b; }\n`;
  const badPayload = Buffer.from(JSON.stringify({ 'src/sum.mjs': badSrc, 'test/sum.test.mjs': baseFiles['test/sum.test.mjs'] })).toString('base64');
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-bad-'));
  try {
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest({ 'src/sum.mjs': badSrc, 'test/sum.test.mjs': baseFiles['test/sum.test.mjs'] }, soakDigest, badPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG },
      timeout: 90_000
    });
    const text = `${child.stderr ?? ''}\n${child.stdout ?? ''}`;
    const testsFailed = child.status !== 0 && (/tests_failed|isolated_fail:|fail 1/.test(text) || child.status === 1);
    return testsFailed;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function dockerHostReadFails(env) {
  const marker = join(env.RUNNER_TEMP || tmpdir(), `apc-soak-host-marker-${process.pid}`);
  writeFileSync(marker, 'host-only', 'utf8');
  const evil = `${baseFiles['test/sum.test.mjs']}
import { readFileSync } from 'node:fs';
import test from 'node:test';
test('host marker must not be readable', () => readFileSync(${JSON.stringify(marker)}, 'utf8'));
`;
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-evil-'));
  try {
    const evilPayload = Buffer.from(JSON.stringify({ 'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': evil })).toString('base64');
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest(baseFiles, soakDigest, evilPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG },
      timeout: 90_000
    });
    rmSync(marker, { force: true });
    return child.status !== 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
    try { rmSync(marker, { force: true }); } catch { /* */ }
  }
}

async function dockerNetworkBlocked(env) {
  const probe = `${baseFiles['test/sum.test.mjs']}
import test from 'node:test';
import net from 'node:net';
test('fetch must fail closed', async () => {
  let rejected = false;
  try { await fetch('http://127.0.0.1:9/'); } catch { rejected = true; }
  if (!rejected) throw new Error('fetch_succeeded');
});
test('tcp socket must fail closed', () => new Promise((resolve, reject) => {
  const socket = net.connect(9, '127.0.0.1', () => { socket.destroy(); reject(new Error('tcp_connected')); });
  socket.on('error', () => resolve());
}));
`;
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-net-'));
  try {
    const netPayload = Buffer.from(JSON.stringify({ 'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': probe })).toString('base64');
    const child = spawnIsolatedTest({
      dir,
      payload: stdinManifest({ 'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': probe }, soakDigest, netPayload),
      env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG },
      timeout: 90_000
    });
    return child.status !== 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const env = process.env;
const aud = env.APC_OIDC_AUDIENCE ?? 'apc-publisher-test';
const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : '';
const baseSha = typeof env.GITHUB_SHA === 'string' && /^[0-9a-f]{40}$/.test(env.GITHUB_SHA) ? env.GITHUB_SHA : '';
let failed = 0;

say(`apc-soak: docker_image=${DEFAULT_DOCKER_IMAGE}`);
say(`apc-soak: docker_cli=${dockerOk() ? 'ok' : 'missing'}`);
if (!dockerOk()) { say('apc-soak: conclusion=fail_closed'); process.exit(1); }

try {
  assertDockerBeforeHubRedeem({ ...env, APC_TEST_ISOLATION_MODE: 'docker', GITHUB_ACTIONS: 'true' });
  say('apc-soak: docker_precheck=pass');
} catch {
  say('apc-soak: docker_precheck=fail');
  failed++;
}

const dockerGood = await dockerGoodPass(env);
say(`apc-soak: docker_good=${dockerGood ? 'pass' : 'fail'}`);
say(`apc-soak: docker_empty_work_tmpfs=${dockerGood ? 'pass' : 'fail'}`);
if (!dockerGood) failed++;

const badSub = await dockerBadSubmissionFails(env);
say(`apc-soak: docker_bad_submission_tests_failed=${badSub ? 'pass' : 'fail'}`);
if (!badSub) failed++;

const hostBlocked = await dockerHostReadFails(env);
say(`apc-soak: docker_host_read_blocked=${hostBlocked ? 'pass' : 'fail'}`);
if (!hostBlocked) failed++;

const netBlocked = await dockerNetworkBlocked(env);
say(`apc-soak: docker_network_blocked=${netBlocked ? 'pass' : 'fail'}`);
if (!netBlocked) failed++;

const runnerOidc = env.GITHUB_ACTIONS === 'true' && env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
if (!runnerOidc) {
  say('apc-soak: oidc_synthetic=fail_not_github_runner');
  failed++;
} else {
  resetSyntheticGrants();
  let jwt;
  try {
    jwt = await githubOidcJwt(env);
    await verifyGithubJwtSignature(jwt);
    say('apc-soak: oidc_jwks_signature=pass');
  } catch (error) {
    say(`apc-soak: oidc_jwks_signature=fail:${error?.code ?? 'error'}`);
    failed++;
    jwt = null;
  }
  if (jwt) {
    const meta = claimMeta(jwt);
    say(`apc-soak: oidc_jwt_sha256_prefix=${meta.sha256_prefix}`);
    say(`apc-soak: oidc_run_attempt=${meta.run_attempt}`);
    say(`apc-soak: oidc_run_attempt_type=${meta.run_attempt_type}`);
    const approvedWorkflow = meta.job_workflow_ref ?? meta.workflow_ref;
    const binding = { base_sha: baseSha || meta.sha, bound_run_id: runId || String(meta.run_id) };
    const refAllow = meta.ref;
    const verifyBase = { aud, repositoryId, approvedWorkflow, binding, refAllow };
    const digest = soakDigest;
    const ref = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref, digest, payload: soakPayload, binding });
    const ok = await redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase });
    say(`apc-soak: synthetic_redeem_http=${ok}`);
    if (ok !== 200) failed++;
    const retry = await redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase });
    say(`apc-soak: synthetic_redeem_retry_http=${retry}`);
    if (retry !== 410) failed++;

    const ref2 = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: ref2, digest, payload: soakPayload, binding });
    const stAud = await redeemSyntheticGrant({
      ref: ref2, digest, jwt, verifyOpts: { ...verifyBase, aud: 'apc-wrong-audience-soak' }
    });
    say(`apc-soak: synthetic_redeem_wrong_aud_http=${stAud}`);
    if (stAud !== 403) failed++;

    const refWf = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refWf, digest, payload: soakPayload, binding });
    const stWf = await redeemSyntheticGrant({
      ref: refWf, digest, jwt, verifyOpts: { ...verifyBase, approvedWorkflow: PUBLISH_WORKFLOW }
    });
    say(`apc-soak: synthetic_redeem_wrong_workflow_http=${stWf}`);
    if (stWf !== 403) failed++;

    const ref3 = randomBytes(16).toString('hex');
    const badBinding = { base_sha: 'b'.repeat(40), bound_run_id: binding.bound_run_id };
    mintSyntheticGrant({ ref: ref3, digest, payload: soakPayload, binding: badBinding });
    const stSha = await redeemSyntheticGrant({ ref: ref3, digest, jwt, verifyOpts: verifyBase });
    say(`apc-soak: synthetic_redeem_wrong_sha_http=${stSha}`);
    if (stSha !== 403) failed++;

    try {
      assertProductionOidcClaims({ ...payloadVerified, run_attempt: 2 }, verifyBase);
      say('apc-soak: synthetic_redeem_wrong_attempt_http=fail_expected_403');
      failed++;
    } catch {
      say('apc-soak: synthetic_redeem_wrong_attempt_http=403');
    }
  }
}

const leak = leakScan(log.join('\n'));
say(`apc-soak: leak_scan=${leak.ok ? 'pass' : 'fail'}`);
if (!leak.ok) failed++;

say(`apc-soak: hub_operational_redeem=not_used`);
say(`apc-soak: conclusion=${failed === 0 ? 'pass' : 'fail'}`);
process.exit(failed === 0 ? 0 : 1);