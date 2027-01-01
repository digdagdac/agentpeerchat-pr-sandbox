// Soak-local submission fixtures (byte-aligned with 0332751 good/base files; not tools/test/fixtures.mjs).

export const REPO_ID = 1512495837;

export const baseFiles = {
  'src/sum.mjs': 'export function sum(left, right) {\n  return left + right;\n}\n',
  'test/sum.test.mjs': `import assert from 'node:assert/strict';
import test from 'node:test';
import { sum } from '../src/sum.mjs';

test('adds two positive integers', () => {
  assert.equal(sum(7, 5), 12);
});

test('adding a negative integer can cross zero', () => {
  assert.equal(sum(2, -5), -3);
});
`
};

export const goodFiles = {
  'src/sum.mjs': `export function sum(left, right) {
  if (!Number.isInteger(left) || !Number.isInteger(right)) {
    throw new TypeError('sum expects two integers');
  }
  return left + right;
}
`,
  'test/sum.test.mjs': `${baseFiles['test/sum.test.mjs']}
test('rejects a fractional number', () => {
  assert.throws(() => sum(1.5, 2), TypeError);
});

test('rejects a numeric string', () => {
  assert.throws(() => sum('1', 2), TypeError);
});
`
};