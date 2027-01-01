// Holds the permission boundaries of apc-publish.yml in place. Text checks only: this repository has no YAML package.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const text = readFileSync(new URL('../../.github/workflows/apc-publish.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const [top, jobs] = text.split('\njobs:\n');
const jobNames = [...jobs.matchAll(/^  ([\w-]+):\s*$/gm)].map(m => m[1]);
const job = Object.fromEntries(jobNames.map((name, i) => {
  const start = jobs.indexOf(`  ${name}:\n`);
  const end = i + 1 < jobNames.length ? jobs.indexOf(`  ${jobNames[i + 1]}:\n`) : jobs.length;
  return [name, jobs.slice(start + `  ${name}:\n`.length, end).replace(/^  #.*\n/gm, '')];
}));
const expressions = part => [...part.matchAll(/\$\{\{(.*?)\}\}/g)].map(match => match[1].trim());

test('allows manual dispatch and a disabled night schedule', () => {
  assert.match(top, /\non:\n  workflow_dispatch:\n/);
  assert.match(top, /schedule:\n    - cron: '7,27,47 13,14,15,16,17,18,19,20 \* \* \*'/);
  assert.doesNotMatch(text, /pull_request_target|inputs|workflow_run|repository_dispatch/);
  assert.match(top, /cancel-in-progress: false/);
  assert.deepEqual(Object.keys(job), ['check', 'test', 'publish']);
});

test('B2 contract: no actions/cache for night state', () => {
  assert.doesNotMatch(text, /actions\/cache/);
  assert.doesNotMatch(text, /apc-night-state/);
});

test('check skips scheduled runs when APC_SCHEDULE_ENABLED is false', () => {
  assert.match(job.check, /if: github\.ref == 'refs\/heads\/main' && github\.repository_id == '1512495837' && \(github\.event_name != 'schedule' \|\| vars\.APC_SCHEDULE_ENABLED == 'true'\)/);
});

test('check holds the room key and cannot write', () => {
  assert.match(job.check, /permissions: \{\}/);
  assert.match(job.check, /    permissions: \{\}\n    environment:\n      name: apc-publisher\n      deployment: false\n/);
  assert.ok(expressions(job.check).includes('secrets.APC_PUBLISHER_TOKEN'));
  assert.doesNotMatch(job.check, /id-token: write/);
});

test('single test job uses OIDC only and has no room secrets or inter-job bearer output', () => {
  assert.match(job.test, /id-token: write/);
  assert.doesNotMatch(job.test, /APC_TOKEN|APC_CONFIG|environment:/);
  assert.match(job.test, /APC_HUB_URL/);
  assert.match(job.test, /node tools\/publish\.mjs test\n/);
  assert.doesNotMatch(job.test, /upload-artifact|download-artifact|test_claim_secret|APC_TEST_CLAIM_SECRET|claim-run/i);
  assert.match(job.test, /GITHUB_RUN_ID/);
  assert.doesNotMatch(job.publish, /APC_TEST_REF|test_ref/);
});

test('B1 contract: no APC_PAYLOAD in workflow outputs or env logs', () => {
  assert.doesNotMatch(text, /APC_PAYLOAD|outputs\.payload|upload-artifact|download-artifact/i);
  assert.doesNotMatch(text, /test_claim_secret|APC_TEST_CLAIM_SECRET/i);
});

test('publish takes a hash and a result, never the payload', () => {
  assert.match(job.publish, /permissions:\n      contents: write\n      pull-requests: write/);
  assert.match(job.publish, /environment:\n      name: apc-publisher/);
  const pubExpr = expressions(job.publish);
  assert.ok(pubExpr.includes('needs.check.outputs.digest'));
  assert.ok(pubExpr.includes('needs.test.outputs.test_result'));
  assert.ok(pubExpr.includes('github.token'));
});

test('no expression is placed inside a script', () => {
  const scripts = [...text.matchAll(/^( +)run: (?:\|\n((?:\1  .*\n|\n)+)|(.*)\n)/gm)].map(match => match[2] ?? match[3]);
  for (const script of scripts) assert.ok(!script.includes('${{'), script);
  assert.ok(text.includes('node tools/publish.mjs check'));
  assert.ok(text.includes('node tools/publish.mjs test'));
  assert.ok(text.includes('node tools/publish.mjs publish'));
  assert.doesNotMatch(text, /test-prep|test-run/);
});

test('the command prints one code and exits with 1 outside its workflow', () => {
  for (const [mode, code] of [['check', 'wrong_context'], ['publish', 'wrong_context'], ['test-prep', 'wrong_context'], ['test-run', 'wrong_context'], ['test', 'wrong_context'], ['x', 'internal_error']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['tools/publish.mjs', mode], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.deepEqual([status, stdout, stderr], [1, `apc-publish: ${code}\n`, '']);
  }
});