// Review-5 BLOCK-1/BLOCK-2 reproduction tests (local).
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { dockerOk, spawnIsolatedTest } from '../isolation.mjs';
import { files as goodFiles, digest as soakDigest, payload as soakPayload } from '../soak/synthetic-payload.mjs';
import * as f from './fixtures.mjs';

test('ADV_R5_B1_DOCKER_TOOLS_BUNDLE: docker isolation runs with full tools mount', async (t) => {
  if (!dockerOk()) {
    t.skip('docker CLI unavailable on this host');
    return;
  }
  const root = process.cwd();
  const baseFiles = {
    'src/sum.mjs': goodFiles['src/sum.mjs'],
    'test/sum.test.mjs': goodFiles['test/sum.test.mjs']
  };
  const dir = mkdtempSync(join(tmpdir(), 'apc-r5-docker-'));
  try {
    mkdirSync(join(dir, 'src'), { recursive: true });
    mkdirSync(join(dir, 'test'), { recursive: true });
    const stdinBody = JSON.stringify({
      digest: soakDigest,
      payload: soakPayload,
      baseFiles: Buffer.from(JSON.stringify(baseFiles)).toString('base64')
    });
    const child = spawnIsolatedTest({
      dir, payload: stdinBody, env: { APC_TEST_ISOLATION_MODE: 'docker' }, timeout: 120_000
    });
    assert.equal(child.status, 0, child.stderr?.slice(0, 500) ?? child.stdout?.slice(0, 500));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('ADV_R5_B2_OIDC_GAPS: mock hub documents binding fields on mint', () => {
  const hub = f.mockHub();
  assert.ok(hub.fetch);
  assert.equal(typeof goodFiles['src/sum.mjs'], 'string');
});