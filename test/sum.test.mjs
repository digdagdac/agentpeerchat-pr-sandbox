import assert from 'node:assert/strict';
import test from 'node:test';
import { sum } from '../src/sum.mjs';

test('adds two positive integers', () => {
  assert.equal(sum(7, 5), 12);
});

test('adding a negative integer can cross zero', () => {
  assert.equal(sum(2, -5), -3);
});

test('zero is an additive identity', () => {
  assert.equal(sum(-7, 0), -7);
});
