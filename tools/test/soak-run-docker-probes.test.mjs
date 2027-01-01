// Regression: docker probe helpers (same module as run.mjs) reject syntax-error false positives.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  appendTestCases, classifySoakChild, hostMarkerPositive, stdinManifest
} from '../soak/docker-probes.mjs';

const root = join(fileURLToPath(new URL('../..', import.meta.url)));
const baseTest = readFileSync(join(root, 'test/sum.test.mjs'), 'utf8');

test('SOAK_PROBE_APPEND: does not duplicate node:test import', () => {
  const extended = appendTestCases(baseTest, `test('x', () => {});`);
  const imports = [...extended.matchAll(/import test from 'node:test';/g)];
  assert.equal(imports.length, 1);
});

test('SOAK_PROBE_SYNTAX: classifySoakChild flags duplicate-import SyntaxError', () => {
  const bad = classifySoakChild({
    status: 1,
    stdout: '',
    stderr: "SyntaxError: Identifier 'test' has already been declared",
    error: null
  });
  assert.equal(bad.pass, false);
  assert.equal(bad.reason, 'syntax_error');
});

test('SOAK_PROBE_BAD_SUB_MANIFEST: good baseFiles in stdin manifest helper', () => {
  const goodSrc = readFileSync(join(root, 'src/sum.mjs'), 'utf8');
  const manifest = JSON.parse(stdinManifest({
    'src/sum.mjs': goodSrc,
    'test/sum.test.mjs': baseTest
  }));
  const base = JSON.parse(Buffer.from(manifest.baseFiles, 'base64').toString('utf8'));
  assert.match(base['src/sum.mjs'], /return left \+ right/);
});

test('SOAK_PROBE_HOST_POSITIVE: host marker readable outside docker', () => {
  assert.equal(hostMarkerPositive({ RUNNER_TEMP: process.env.TEMP || process.env.TMP }), true);
});