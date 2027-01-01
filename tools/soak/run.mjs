// GHA synthetic soak: Docker operational path + real OIDC/hub redeem probes (safe logs only).
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { githubOidcJwt } from '../oidc.mjs';
import { assertDockerBeforeHubRedeem, DEFAULT_DOCKER_IMAGE, dockerOk, spawnIsolatedTest } from '../isolation.mjs';
import { testIsolated } from '../publish.mjs';
import { leakScan } from './leak-scan.mjs';
import { digest as soakDigest, files, payload as soakPayload, repositoryId } from './synthetic-payload.mjs';

const root = process.cwd();
const baseFiles = {
  'src/sum.mjs': readFileSync(join(root, 'src/sum.mjs'), 'utf8'),
  'test/sum.test.mjs': readFileSync(join(root, 'test/sum.test.mjs'), 'utf8')
};
const APPROVED_WORKFLOW = 'digdagdac/agentpeerchat-pr-sandbox/.github/workflows/apc-publish.yml@refs/heads/main';

const log = [];
const say = (line) => { console.log(line); log.push(line); };

function decodeJwtBody(jwt) {
  const body = jwt.split('.')[1];
  if (!body) return null;
  return JSON.parse(Buffer.from(body.replaceAll('-', '+').replaceAll('_', '/'), 'base64').toString('utf8'));
}

function jwtClaimSummary(jwt) {
  const json = decodeJwtBody(jwt);
  if (!json) return {};
  return {
    ref: json.ref,
    aud: json.aud,
    repository_id: json.repository_id,
    run_id: json.run_id,
    run_attempt: json.run_attempt,
    run_attempt_type: typeof json.run_attempt,
    workflow_ref: json.workflow_ref,
    job_workflow_ref: json.job_workflow_ref,
    sha: json.sha,
    job_workflow_sha: json.job_workflow_sha,
    sha256_prefix: createHash('sha256').update(jwt).digest('hex').slice(0, 16)
  };
}

function hubRedeemStatus(hubUrl, { ref, digest, oidcJwt }) {
  return fetch(`${hubUrl}/api/v1/publisher/test-grants/${encodeURIComponent(ref)}/redeem`, {
    method: 'POST', redirect: 'error',
    headers: { Authorization: `Bearer ${oidcJwt}`, 'content-type': 'application/json' },
    body: JSON.stringify({ repository_id: repositoryId, digest })
  }).then(r => r.status);
}

function stdinManifest(extraFiles = baseFiles) {
  return JSON.stringify({
    digest: soakDigest,
    payload: soakPayload,
    baseFiles: Buffer.from(JSON.stringify(extraFiles)).toString('base64')
  });
}

async function dockerGoodPass(env) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-docker-'));
  try {
    const child = spawnIsolatedTest({
      dir, payload: stdinManifest(), env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG }, timeout: 90_000
    });
    if (child.status !== 0 || child.error) {
      const outLines = (child.stdout || '').trim().split(/\r?\n/).filter((line) => line.length);
      const errLines = (child.stderr || '').trim().split(/\r?\n/).filter((line) => line.length);
      say(`apc-soak: docker_good_exit=${child.status ?? 'null'}`);
      const diag = [...outLines, ...errLines].find((line) => line.startsWith('isolated_fail:'));
      say(`apc-soak: docker_good_reason=${diag ?? errLines.find((line) => /tests_failed|isolation_|payload_/.test(line)) ?? 'unknown'}`);
      for (const line of errLines.slice(-6)) say(`apc-soak: docker_trace=${line.slice(0, 100)}`);
    }
    return child.status === 0 && !child.error;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function dockerHostReadFails(env) {
  const dir = mkdtempSync(join(env.RUNNER_TEMP || tmpdir(), 'apc-soak-evil-'));
  const evil = `${baseFiles['test/sum.test.mjs']}\nimport { readFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('x', () => readFileSync('/etc/passwd'));\n`;
  const evilPayload = Buffer.from(JSON.stringify({ 'src/sum.mjs': files['src/sum.mjs'], 'test/sum.test.mjs': evil })).toString('base64');
  try {
    const stdinBody = JSON.stringify({ digest: soakDigest, payload: evilPayload, baseFiles: Buffer.from(JSON.stringify(baseFiles)).toString('base64') });
    const child = spawnIsolatedTest({ dir, payload: stdinBody, env: { ...env, APC_TEST_ISOLATION_MODE: 'docker', APC_SOAK_DIAG: env.APC_SOAK_DIAG }, timeout: 90_000 });
    return child.status !== 0;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const env = process.env;
const hubUrl = (env.APC_HUB_URL || (() => { try { return JSON.parse(env.APC_CONFIG ?? '').url; } catch { return ''; } })())?.replace(/\/$/, '');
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

const hostBlocked = await dockerHostReadFails(env);
say(`apc-soak: docker_host_read_blocked=${hostBlocked ? 'pass' : 'fail'}`);
if (!hostBlocked) failed++;

const ref = env.APC_TEST_REF;
const digest = env.APC_DIGEST ?? soakDigest;
const runId = env.GITHUB_RUN_ID ? String(env.GITHUB_RUN_ID) : '';

let jwt;
try {
  jwt = await githubOidcJwt(env);
  const sum = jwtClaimSummary(jwt);
  say(`apc-soak: oidc_jwt_sha256_prefix=${sum.sha256_prefix}`);
  say(`apc-soak: oidc_ref=${sum.ref ?? 'unknown'}`);
  say(`apc-soak: oidc_workflow_ref=${sum.workflow_ref ?? 'unknown'}`);
  say(`apc-soak: oidc_job_workflow_ref=${sum.job_workflow_ref ?? 'unknown'}`);
  say(`apc-soak: oidc_sha=${sum.sha ?? 'unknown'}`);
  say(`apc-soak: oidc_job_workflow_sha=${sum.job_workflow_sha ?? 'unknown'}`);
  say(`apc-soak: oidc_run_id=${sum.run_id ?? 'unknown'}`);
  say(`apc-soak: oidc_run_attempt=${sum.run_attempt ?? 'unknown'}`);
  say(`apc-soak: oidc_run_attempt_type=${sum.run_attempt_type ?? 'unknown'}`);
  say(`apc-soak: oidc_aud=${Array.isArray(sum.aud) ? sum.aud.join(',') : sum.aud ?? 'unknown'}`);
  const attemptOk = sum.run_attempt === 1 || sum.run_attempt === '1';
  say(`apc-soak: oidc_run_attempt_ok=${attemptOk ? 'yes' : 'no'}`);
  if (!attemptOk) failed++;
  const wf = sum.job_workflow_ref ?? sum.workflow_ref;
  const policyMatch = wf === APPROVED_WORKFLOW && sum.ref === 'refs/heads/main';
  say(`apc-soak: oidc_policy_workflow_match=${policyMatch ? 'yes' : 'no'}`);
} catch (error) {
  say(`apc-soak: oidc_fetch=${error?.code ?? 'fail'}`);
  failed++;
}

try {
  const badJwt = await githubOidcJwt({ ...env, APC_OIDC_AUDIENCE: 'apc-wrong-audience-soak' });
  const badAud = jwtClaimSummary(badJwt).aud;
  const wrongOk = badAud === 'apc-wrong-audience-soak' || (Array.isArray(badAud) && badAud.includes('apc-wrong-audience-soak'));
  say(`apc-soak: oidc_wrong_aud_issue=${wrongOk ? 'github_issued' : 'unexpected'}`);
  if (hubUrl && ref && digest && wrongOk) {
    const status = await hubRedeemStatus(hubUrl, { ref, digest, oidcJwt: badJwt });
    say(`apc-soak: hub_redeem_wrong_aud_http=${status}`);
    if (status === 200) failed++;
    else if (status !== 403) say(`apc-soak: hub_redeem_wrong_aud_note=expected_403_got_${status}`);
  }
} catch {
  say('apc-soak: oidc_wrong_aud=reject_local');
}

if (hubUrl?.startsWith('https://') && jwt && ref && digest) {
  const status = await hubRedeemStatus(hubUrl, { ref, digest, oidcJwt: jwt });
  say(`apc-soak: hub_redeem_http=${status}`);
  if (status === 200) {
    try {
      await testIsolated({
        fetch, dir: root, baseFiles, now: Date.now, log: () => {},
        env: {
          ...env, APC_TEST_REF: ref, APC_DIGEST: digest, GITHUB_RUN_ID: runId,
          APC_HUB_URL: hubUrl, APC_TEST_ISOLATION_MODE: 'docker'
        }
      });
      say('apc-soak: hub_docker_test_job=pass');
    } catch (error) {
      say(`apc-soak: hub_docker_test_job=${error?.code ?? 'fail'}`);
      failed++;
    }
    const retry = await hubRedeemStatus(hubUrl, { ref, digest, oidcJwt: jwt });
    say(`apc-soak: hub_redeem_retry_http=${retry}`);
    if (retry !== 410) failed++;
  } else if (status === 403) {
    say('apc-soak: hub_redeem_note=expected_workflow_ref_or_hub_revision_or_binding');
    const retry = await hubRedeemStatus(hubUrl, { ref, digest, oidcJwt: jwt });
    say(`apc-soak: hub_redeem_retry_http=${retry}`);
    say(`apc-soak: hub_redeem_measured=403_jwks_path`);
  } else if (status === 410) {
    say('apc-soak: hub_redeem_note=grant_already_consumed_or_gone');
  } else if (status >= 500) {
    say('apc-soak: hub_redeem_note=hub_unavailable');
    failed++;
  } else {
    say(`apc-soak: hub_redeem_note=unexpected_http_${status}`);
    failed++;
  }
} else if (hubUrl?.startsWith('https://') && jwt && !ref) {
  say('apc-soak: hub_redeem_http=skipped_no_grant');
  say('apc-soak: hub_redeem_note=mint_skip_or_missing_binding');
} else {
  say('apc-soak: hub_redeem_http=skipped');
  if (!hubUrl?.startsWith('https://')) say('apc-soak: hub_redeem_note=no_APC_HUB_URL');
}

const leak = leakScan(log.join('\n'));
say(`apc-soak: leak_scan=${leak.ok ? 'pass' : 'fail'}`);
if (!leak.ok) failed++;

say(`apc-soak: conclusion=${failed === 0 ? 'pass' : 'fail'}`);
process.exit(failed === 0 ? 0 : 1);