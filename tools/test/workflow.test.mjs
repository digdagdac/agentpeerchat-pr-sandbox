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

test('starts by hand only, without inputs, and with no permission by default', () => {
  assert.match(top, /\non:\n  workflow_dispatch:\n\npermissions: \{\}\n/);
  assert.doesNotMatch(text, /schedule|pull_request_target|inputs|workflow_run|repository_dispatch/);
  assert.match(top, /cancel-in-progress: false/);
  assert.deepEqual(Object.keys(job), ['check', 'test', 'publish']);
});

test('uses no Action, cache or artifact', () => assert.doesNotMatch(text, /uses:|cache|artifact|npm|npx|curl/i));

test('check holds the room key and cannot write', () => {
  assert.match(job.check, /if: github\.ref == 'refs\/heads\/main' && github\.repository_id == '1512495837'/);
  assert.match(job.check, /    permissions: \{\}\n    environment:\n      name: apc-publisher\n      deployment: false\n/);
  assert.deepEqual(expressions(job.check), ['steps.check.outputs.digest', 'steps.check.outputs.payload', 'secrets.APC_PUBLISHER_TOKEN', 'secrets.APC_PUBLISHER_CONFIG']);
});

test('test holds nothing and returns nothing', () => {
  assert.match(job.test, /    permissions: \{\}\n    steps:/);
  assert.doesNotMatch(job.test, /environment:|outputs:\n|secrets|token/i);
  assert.deepEqual(expressions(job.test), ['needs.check.outputs.payload']);
});

test('publish takes a hash and a result, never the payload', () => {
  assert.match(job.publish, /    permissions:\n      contents: write\n      pull-requests: write\n    environment:\n      name: apc-publisher\n/);
  assert.deepEqual(expressions(job.publish), ["!cancelled() && needs.check.result == 'success' && needs.check.outputs.digest != ''",
    'secrets.APC_PUBLISHER_TOKEN', 'secrets.APC_PUBLISHER_CONFIG', 'needs.check.outputs.digest', 'needs.test.result', 'github.token']);
});

test('no expression is placed inside a script', () => {
  const scripts = [...text.matchAll(/^( +)run: (?:\|\n((?:\1  .*\n|\n)+)|(.*)\n)/gm)].map(match => match[2] ?? match[3]);
  assert.equal(scripts.length, 6);
  for (const script of scripts) assert.ok(!script.includes('${{'), script);
  assert.deepEqual(scripts.filter(script => !script.includes('\n')), ['node tools/publish.mjs check', 'node tools/publish.mjs test', 'node tools/publish.mjs publish']);
});

test('the command prints one code and exits with 1 outside its workflow', () => {
  for (const [mode, code] of [['check', 'wrong_context'], ['publish', 'wrong_context'], ['test', 'payload_invalid'], ['x', 'internal_error']]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, ['tools/publish.mjs', mode], { cwd: root, encoding: 'utf8', env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot } });
    assert.deepEqual([status, stdout, stderr], [1, `apc-publish: ${code}\n`, '']);
  }
});
