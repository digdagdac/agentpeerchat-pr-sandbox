// GHA synthetic soak: Docker probes + GitHub JWKS-verified in-runner synthetic redeem (no operational hub).
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubOidcJwt } from './_bundle/oidc.mjs';
import { assertDockerBeforeHubRedeem, DEFAULT_DOCKER_IMAGE, dockerOk } from './_bundle/isolation.mjs';
import {
  closeHostNetwork, dockerBadSubmissionFails, dockerEmptyWorkTmpfs, dockerGoodPass, dockerHostReadFails,
  dockerNetworkBlocked, hostMarkerPositive, hostNetworkPositive
} from './docker-probes.mjs';
import { assertProductionOidcClaims, verifyGithubJwtSignature } from './github-jwks-verify.mjs';
import { leakScan } from './leak-scan.mjs';
import { mintSyntheticGrant, redeemSyntheticGrant, resetSyntheticGrants } from './synthetic-grant-memory.mjs';
import { digest as soakDigest, payload as soakPayload, repositoryId } from './synthetic-payload.mjs';

const PUBLISH_WORKFLOW = 'digdagdac/agentpeerchat-pr-sandbox/.github/workflows/apc-publish.yml@refs/heads/main';

const root = process.cwd();
const baseFiles = {
  'src/sum.mjs': readFileSync(join(root, 'src/sum.mjs'), 'utf8'),
  'test/sum.test.mjs': readFileSync(join(root, 'test/sum.test.mjs'), 'utf8')
};

const log = [];
const say = (line) => { console.log(line); log.push(line); };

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

function tamperJwtSignature(jwt) {
  const parts = jwt.split('.');
  if (parts.length !== 3 || !parts[2]) return jwt;
  const sig = parts[2];
  const head = sig[0] === 'A' ? 'B' : 'A';
  return `${parts[0]}.${parts[1]}.${head}${sig.slice(1)}`;
}

function assertHubDenied(fn) {
  try {
    fn();
    return false;
  } catch (error) {
    return error?.code === 'hub_denied';
  }
}

async function redeemStatus(promise) {
  const res = await promise;
  return res.status;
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

const hostMarkerOk = hostMarkerPositive(env);
say(`apc-soak: host_marker_positive=${hostMarkerOk ? 'pass' : 'fail'}`);
if (!hostMarkerOk) failed++;

const hostNet = await hostNetworkPositive(env);
say(`apc-soak: host_network_positive=${hostNet.fetchOk ? 'pass' : 'fail'}`);
say(`apc-soak: host_network_gateway=${hostNet.hostTarget}`);
if (!hostNet.fetchOk || !hostNet.port) failed++;

const marker = join(env.RUNNER_TEMP || tmpdir(), `apc-soak-host-marker-${process.pid}`);
writeFileSync(marker, 'host-only', 'utf8');

const emptyWork = await dockerEmptyWorkTmpfs(env, baseFiles);
say(`apc-soak: docker_empty_work_tmpfs=${emptyWork ? 'pass' : 'fail'}`);
if (!emptyWork) failed++;

const dockerGood = await dockerGoodPass(env, baseFiles);
say(`apc-soak: docker_good=${dockerGood ? 'pass' : 'fail'}`);
if (!dockerGood) failed++;

const badSub = await dockerBadSubmissionFails(env, baseFiles);
say(`apc-soak: docker_bad_submission_tests_failed=${badSub ? 'pass' : 'fail'}`);
if (!badSub) failed++;

const hostBlocked = await dockerHostReadFails(env, baseFiles, marker);
say(`apc-soak: docker_host_read_blocked=${hostBlocked ? 'pass' : 'fail'}`);
if (!hostBlocked) failed++;

const netBlocked = await dockerNetworkBlocked(env, baseFiles, hostNet);
say(`apc-soak: docker_network_blocked=${netBlocked ? 'pass' : 'fail'}`);
if (!netBlocked) failed++;

await closeHostNetwork(hostNet);
rmSync(marker, { force: true });

const runnerOidc = env.GITHUB_ACTIONS === 'true' && env.ACTIONS_ID_TOKEN_REQUEST_URL && env.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
if (!runnerOidc) {
  say('apc-soak: oidc_synthetic=fail_not_github_runner');
  failed++;
} else {
  resetSyntheticGrants();
  let jwt;
  let payloadVerified;
  try {
    jwt = await githubOidcJwt(env);
    payloadVerified = await verifyGithubJwtSignature(jwt);
    say('apc-soak: oidc_jwks_signature=pass');
  } catch (error) {
    say(`apc-soak: oidc_jwks_signature=fail:${error?.code ?? 'error'}`);
    failed++;
    jwt = null;
    payloadVerified = null;
  }
  if (jwt && payloadVerified) {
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
    const ok = await redeemStatus(redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase }));
    say(`apc-soak: synthetic_redeem_http=${ok}`);
    if (ok !== 200) failed++;
    const retry = await redeemStatus(redeemSyntheticGrant({ ref, digest, jwt, verifyOpts: verifyBase }));
    say(`apc-soak: synthetic_redeem_retry_http=${retry}`);
    if (retry !== 410) failed++;

    const refTamper = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refTamper, digest, payload: soakPayload, binding });
    const stSig = await redeemStatus(redeemSyntheticGrant({
      ref: refTamper, digest, jwt: tamperJwtSignature(jwt), verifyOpts: verifyBase
    }));
    say(`apc-soak: synthetic_redeem_tampered_sig_http=${stSig}`);
    if (stSig !== 403) failed++;

    const expired403 = assertHubDenied(() => assertProductionOidcClaims({ ...payloadVerified, exp: 1 }, verifyBase));
    say(`apc-soak: synthetic_redeem_expired_http=${expired403 ? 403 : 'fail'}`);
    if (!expired403) failed++;

    const refRepo = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refRepo, digest, payload: soakPayload, binding });
    const stRepo = await redeemStatus(redeemSyntheticGrant({
      ref: refRepo, digest, jwt, verifyOpts: { ...verifyBase, repositoryId: '9999999999' }
    }));
    say(`apc-soak: synthetic_redeem_wrong_repository_id_http=${stRepo}`);
    if (stRepo !== 403) failed++;

    const refRef = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refRef, digest, payload: soakPayload, binding });
    const stRef = await redeemStatus(redeemSyntheticGrant({
      ref: refRef, digest, jwt, verifyOpts: { ...verifyBase, refAllow: 'refs/heads/evil' }
    }));
    say(`apc-soak: synthetic_redeem_wrong_ref_http=${stRef}`);
    if (stRef !== 403) failed++;

    const refRun = randomBytes(16).toString('hex');
    mintSyntheticGrant({
      ref: refRun, digest, payload: soakPayload, binding: { ...binding, bound_run_id: '0' }
    });
    const stRun = await redeemStatus(redeemSyntheticGrant({ ref: refRun, digest, jwt, verifyOpts: verifyBase }));
    say(`apc-soak: synthetic_redeem_wrong_run_id_http=${stRun}`);
    if (stRun !== 403) failed++;

    const refDig = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refDig, digest, payload: soakPayload, binding });
    const stDig = await redeemStatus(redeemSyntheticGrant({
      ref: refDig, digest: 'f'.repeat(64), jwt, verifyOpts: verifyBase
    }));
    say(`apc-soak: synthetic_redeem_wrong_digest_http=${stDig}`);
    if (stDig !== 409) failed++;

    const ref2 = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: ref2, digest, payload: soakPayload, binding });
    const stAud = await redeemStatus(redeemSyntheticGrant({
      ref: ref2, digest, jwt, verifyOpts: { ...verifyBase, aud: 'apc-wrong-audience-soak' }
    }));
    say(`apc-soak: synthetic_redeem_wrong_aud_http=${stAud}`);
    if (stAud !== 403) failed++;

    const refWf = randomBytes(16).toString('hex');
    mintSyntheticGrant({ ref: refWf, digest, payload: soakPayload, binding });
    const stWf = await redeemStatus(redeemSyntheticGrant({
      ref: refWf, digest, jwt, verifyOpts: { ...verifyBase, approvedWorkflow: PUBLISH_WORKFLOW }
    }));
    say(`apc-soak: synthetic_redeem_wrong_workflow_http=${stWf}`);
    if (stWf !== 403) failed++;

    const ref3 = randomBytes(16).toString('hex');
    const badBinding = { base_sha: 'b'.repeat(40), bound_run_id: binding.bound_run_id };
    mintSyntheticGrant({ ref: ref3, digest, payload: soakPayload, binding: badBinding });
    const stSha = await redeemStatus(redeemSyntheticGrant({ ref: ref3, digest, jwt, verifyOpts: verifyBase }));
    say(`apc-soak: synthetic_redeem_wrong_sha_http=${stSha}`);
    if (stSha !== 403) failed++;

    const attempt403 = assertHubDenied(() => assertProductionOidcClaims({ ...payloadVerified, run_attempt: 2 }, verifyBase));
    say(`apc-soak: synthetic_redeem_wrong_attempt_http=${attempt403 ? 403 : 'fail'}`);
    if (!attempt403) failed++;
  }
}

const leak = leakScan(log.join('\n'));
say(`apc-soak: leak_scan=${leak.ok ? 'pass' : 'fail'}`);
if (!leak.ok) failed++;

say(`apc-soak: hub_operational_redeem=not_used`);
say(`apc-soak: conclusion=${failed === 0 ? 'pass' : 'fail'}`);
process.exit(failed === 0 ? 0 : 1);