// Regression for apc164-night-review-3.md B-1 and B-2 blockers.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { access } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { check, run } from '../publish.mjs';
import * as f from './fixtures.mjs';

const yml = readFileSync(new URL('../../.github/workflows/apc-publish.yml', import.meta.url), 'utf8');
const common = {
  GITHUB_REPOSITORY: f.REPO, GITHUB_REPOSITORY_ID: String(f.REPO_ID), GITHUB_REF: 'refs/heads/main', GITHUB_SHA: f.BASE, GITHUB_RUN_ID: f.GITHUB_RUN_ID,
  APC_TOKEN: f.HUB_TOKEN, APC_CONFIG: JSON.stringify(f.config)
};

test('ADV_R3_B1_NO_PUBLIC_ARTIFACT: workflow does not use GitHub artifacts', () => {
  assert.doesNotMatch(yml, /upload-artifact|download-artifact/);
  assert.match(yml, /GITHUB_RUN_ID/);
  assert.match(yml, /APC_HUB_URL/);
});

test('ADV_R3_B1_STAGING_CLEANUP: isolated test uses stdin only (no manifest.json on disk)', async () => {
  const hub = f.mockHub();
  const digestOut = await check({
    fetch: hub.fetch, env: common, baseFiles: f.baseFiles, now: () => f.NOW, log: () => {}, output: () => {}
  });
  const dir = mkdtempSync(join(tmpdir(), 'apc-r3-clean-'));
  mkdirSync(join(dir, 'src'), { recursive: true });
  mkdirSync(join(dir, 'test'), { recursive: true });
  const manifest = join(dir, 'manifest.json');
  const guard = pathToFileURL(fileURLToPath(new URL('../isolation-guard.mjs', import.meta.url))).href;
  const isolated = fileURLToPath(new URL('../isolated-test.mjs', import.meta.url));
  const stdinBody = JSON.stringify({
    digest: digestOut.digest,
    payload: Buffer.from(JSON.stringify(f.goodFiles)).toString('base64'),
    baseFiles: Buffer.from(JSON.stringify(f.baseFiles)).toString('base64')
  });
  const child = spawnSync(process.execPath, ['--import', guard, isolated, dir], {
    cwd: dir,
    env: { ...Object.fromEntries(['PATH', 'HOME', 'SystemRoot'].filter(k => process.env[k]).map(k => [k, process.env[k]])), APC_ISOLATION_ROOT: dir },
    input: stdinBody, stdio: ['pipe', 'pipe', 'pipe'], encoding: 'utf8'
  });
  assert.equal(child.status, 0);
  await assert.rejects(access(manifest), /ENOENT/);
});

test('ADV_R3_B2_MANUAL_PUBLISH_NO_PHASE: active night blocks manual publish without APC_SCHEDULE_PHASE', async () => {
  const hub = f.mockHub();
  hub.ledgerState = { ...hub.ledgerState, night: '20261231', published: 1, _hubLedger: true };
  const lines = [];
  const status = await run('publish', {
    fetch: hub.fetch,
    env: { ...common, APC_SCHEDULE_ATTEMPT: '0', APC_SCHEDULE_ENABLED: 'true', APC_DIGEST: 'a'.repeat(64), APC_TEST_RESULT: 'success', GH_TOKEN: f.GITHUB_TOKEN },
    baseFiles: f.baseFiles, now: () => f.NOW, log: l => lines.push(l), output: () => {}
  });
  assert.equal(status, 1);
  assert.ok(lines.includes('apc-publish: schedule_manual_forbidden'));
});

test('ADV_R3_B2_HUB_IF_MATCH: mock hub rejects PUT without If-Match', async () => {
  const hub = f.mockHub();
  hub.ledgerState = { ...hub.ledgerState, _hubLedger: true, _stateVersion: 3 };
  const res = await hub.fetch(`${f.config.url}/api/v1/publisher/night/state?repository_id=${f.REPO_ID}`, {
    method: 'PUT',
    redirect: 'error',
    headers: { Authorization: `Bearer ${f.HUB_TOKEN}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...hub.ledgerState, attempts: 1 })
  });
  assert.equal(res.status, 412);
});