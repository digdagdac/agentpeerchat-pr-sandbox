// Holds the permission boundaries of apc-publish.yml in place. Text checks only: this repository has no YAML package.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const text = readFileSync(new URL('../../.github/workflows/apc-publish.yml', import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const [top, jobs] = text.split('\njobs:\n');
const job = Object.fromEntries(jobs.split(/^(?=  [a-z]+:$)/m).filter(part => /^  [a-z]+:/.test(part)).map(part => [/^  ([a-z]+):/.exec(part)[1], part.replace(/^  #.*\n/gm, '')]));
const expressions = part => [...part.matchAll(/\$\{\{(.*?)\}\}/g)].map(match => match[1].trim());

test('allows manual dispatch and a disabled night schedule', () => {
  assert.match(top, /\non:\n  workflow_dispatch:\n/);
  assert.match(top, /schedule:\n    - cron: '7,27,47 13,14,15,16,17,18,19,20 \* \* \*'/);
  assert.doesNotMatch(text, /pull_request_target|inputs|workflow_run|repository_dispatch/);
  assert.match(top, /cancel-in-progress: false/);
  assert.deepEqual(Object.keys(job), ['check', 'test', 'publish']);
});

test('uses only the night-state cache Action', () => {
  const uses = [...text.matchAll(/uses: (\S+)/g)].map(m => m[1]);
  assert.ok(uses.every(u => u.startsWith('actions/cache/')), uses.join(','));
  assert.doesNotMatch(text, /artifact|npm|npx|curl/i);
});

test('check skips scheduled runs when APC_SCHEDULE_ENABLED is false', () => {
  assert.match(job.check, /if: github\.ref == 'refs\/heads\/main' && github\.repository_id == '1512495837' && \(github\.event_name != 'schedule' \|\| vars\.APC_SCHEDULE_ENABLED == 'true'\)/);
});

test('night cache restore and save keys are split per leg', () => {
  assert.match(text, /apc-night-state-\$\{\{ github\.repository_id \}\}-\$\{\{ github\.run_id \}\}-check/);
  assert.match(text, /apc-night-state-\$\{\{ github\.repository_id \}\}-\$\{\{ github\.run_id \}\}-publish/);
  assert.doesNotMatch(text, /if: always\(\) && \(github\.event_name == 'schedule'/);
});

test('check holds the room key and cannot write', () => {
  assert.match(job.check, /permissions: \{\}/);
  assert.match(job.check, /    permissions: \{\}\n    environment:\n      name: apc-publisher\n      deployment: false\n/);
  assert.ok(expressions(job.check).includes('secrets.APC_PUBLISHER_TOKEN'));
  assert.ok(expressions(job.check).includes("github.event_name == 'schedule' && '1' || '0'"));
});

test('test holds nothing and returns nothing', () => {
  assert.match(job.test, /    permissions: \{\}\n    steps:/);
  assert.doesNotMatch(job.test, /environment:|outputs:\n|secrets|token/i);
  assert.deepEqual(expressions(job.test), ['needs.check.outputs.payload']);
});

test('B1_DEFERRED: test job env still lists APC_PAYLOAD until designer payload transfer', () => {
  assert.match(job.test, /APC_PAYLOAD: \$\{\{ needs\.check\.outputs\.payload \}\}/);
});

test('publish takes a hash and a result, never the payload', () => {
  assert.match(job.publish, /    permissions:\n      contents: write\n      pull-requests: write\n    environment:\n      name: apc-publisher\n/);
  const pubExpr = expressions(job.publish);
  assert.ok(pubExpr.includes('needs.check.outputs.digest'));
  assert.ok(pubExpr.includes('github.token'));
  assert.ok(pubExpr.includes("vars.APC_SCHEDULE_ENABLED || 'false'"));
});

test('no expression is placed inside a script', () => {
  const scripts = [...text.matchAll(/^( +)run: (?:\|\n((?:\1  .*\n|\n)+)|(.*)\n)/gm)].map(match => match[2] ?? match[3]);
  assert.equal(scripts.length, 6);
  assert.match(text, /APC_SCHEDULE_ATTEMPT/);
  assert.match(text, /APC_SCHEDULE_ENABLED/);
  for (const script of scripts) assert.ok(!script.includes('${{'), script);
  assert.deepEqual(scripts.filter(script => !script.includes('\n')), ['node tools/publish.mjs check', 'node tools/publish.mjs test', 'node tools/publish.mjs publish']);
});

test('the command prints one code and exits with 1 outside its workflow', () => {
  for (const [mode, code] of [['check', 'wrong_context'], ['publish', 'wrong_context'], ['test', 'payload_invalid'], ['x', 'internal_error']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['tools/publish.mjs', mode], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.deepEqual([status, stdout, stderr], [1, `apc-publish: ${code}\n`, '']);
  }
});
