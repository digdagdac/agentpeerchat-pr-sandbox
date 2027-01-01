// Runs real child processes, as the test job does.
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { check, runTests, testPrep, testRun } from '../publish.mjs';
import * as f from './fixtures.mjs';

const { baseFiles, goodFiles, REPO, REPO_ID, BASE, HUB_TOKEN, config } = f;
const runEnv = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: BASE, APC_TOKEN: HUB_TOKEN, APC_CONFIG: JSON.stringify(config) };
const prepEnv = { GITHUB_REPOSITORY: REPO, GITHUB_REPOSITORY_ID: String(REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: BASE, APC_HUB_URL: config.url, APC_OIDC_JWT: 'stub-oidc-jwt-runner-test' };

async function repo(t) {
  const dir = await mkdtemp(join(tmpdir(), 'apc-publish-'));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }));
  await mkdir(join(dir, 'src')); await mkdir(join(dir, 'test'));
  for (const [path, content] of Object.entries(baseFiles)) await writeFile(join(dir, path), content);
  return dir;
}
const payload = files => Buffer.from(JSON.stringify(files)).toString('base64');
const head = "import assert from 'node:assert/strict';\nimport test from 'node:test';\nimport { sum } from '../src/sum.mjs';\n";
const fails = async (t, files, code = 'tests_failed', options) => {
  const dir = await repo(t);
  assert.throws(() => runTests({ dir, payload: payload(files), ...options }), error => error.code === code);
};

test('runs the submitted tests and passes them', async t => {
  const dir = await repo(t);
  runTests({ dir, payload: payload(goodFiles) });
  assert.equal(await readFile(join(dir, 'src/sum.mjs'), 'utf8'), goodFiles['src/sum.mjs']);
});

test('detects wrong code, broken syntax, removed, skipped and todo tests', async t => {
  await fails(t, { 'src/sum.mjs': 'export const sum = () => 0;\n' });
  await fails(t, { 'src/sum.mjs': 'export const sum = (;\n' });
  await fails(t, { 'test/sum.test.mjs': `${head}test('only one', () => { assert.equal(sum(1, 1), 2); });\n` });
  await fails(t, { 'test/sum.test.mjs': `${baseFiles['test/sum.test.mjs']}test.skip('later', () => {});\n` });
  await fails(t, { 'test/sum.test.mjs': `${baseFiles['test/sum.test.mjs']}test.todo('later');\n` });
});

test('detects a plain early exit and plain fake output', async t => {
  await fails(t, { 'src/sum.mjs': 'process.exit(0);\n' });
  await fails(t, { 'src/sum.mjs': `console.log('TAP version 13\\nok 1 - a\\nok 2 - b\\n1..2\\n# tests 2\\n# suites 0\\n# pass 2\\n# fail 0\\n# cancelled 0\\n# skipped 0\\n# todo 0\\n# duration_ms 1');\nprocess.exit(0);\n` });
});

test('kills submitted code that hangs', { timeout: 30_000 }, async t => {
  const started = Date.now();
  await fails(t, { 'src/sum.mjs': 'export const sum = () => { for (;;); };\n' }, 'tests_failed', { timeout: 3000 });
  await fails(t, { 'src/sum.mjs': 'for (;;);\n' }, 'tests_failed', { timeout: 3000 });
  assert.ok(Date.now() - started < 25_000);
});

test('the child sees none of the environment of the job', async t => {
  process.env.APC_MARKER = 'marker-environment-0003'; process.env.GITHUB_OUTPUT = 'marker-output-0004';
  t.after(() => { delete process.env.APC_MARKER; delete process.env.GITHUB_OUTPUT; });
  const names = `Object.keys(process.env).filter(k => /^(APC|GITHUB|ACTIONS|RUNNER|GH)_/.test(k) && k !== 'APC_ISOLATION_ROOT')`;
  const dir = await repo(t);
  runTests({ dir, payload: payload({ 'test/sum.test.mjs': `${baseFiles['test/sum.test.mjs']}\ntest('empty', () => { assert.deepEqual(${names}, []); });\n` }) });
});

test('nothing the child prints reaches the log', async t => {
  const dir = await repo(t);
  const hub = f.mockHub();
  const { digest, testRef } = await check({ fetch: hub.fetch, env: runEnv, baseFiles, now: () => f.NOW, log: () => {}, output: () => {} });
  let claimSecret;
  await testPrep({
    fetch: hub.fetch, dir, baseFiles, now: () => f.NOW,
    env: { ...prepEnv, APC_TEST_REF: testRef, APC_DIGEST: digest, GITHUB_RUN_ID: 'stub-run' },
    log: () => {}, output: o => { claimSecret = o.test_claim_secret; }
  });
  await testRun({
    fetch: hub.fetch, dir, baseFiles,
    env: { ...prepEnv, APC_TEST_REF: testRef, APC_DIGEST: digest, APC_TEST_CLAIM_SECRET: claimSecret }
  });
});

test('refuses a payload that is not the two known files', async t => {
  for (const value of ['', 'x', payload([]), payload({}), payload({ '../x': 'a' }), payload({ 'src/sum.mjs': 1 }), payload({ 'src/sum.mjs': 'a', 'tools/publish.mjs': 'b' })]) {
    const dir = await repo(t);
    assert.throws(() => runTests({ dir, payload: value }), error => error.code === 'payload_invalid');
  }
});

test('known limit: tests that assert nothing pass here, and gain nothing', async t => {
  // The submission controls this process, so its result is advice. The job holds no credential, and publish uses only the
  // content that check validated. The reviewer and the person who merges still have to read the code.
  const dir = await repo(t);
  runTests({ dir, payload: payload({ 'src/sum.mjs': 'export const sum = () => 0;\n', 'test/sum.test.mjs': `${head}test('a', () => {});\ntest('b', () => {});\n` }) });
});
