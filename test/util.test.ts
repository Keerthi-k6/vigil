import assert from 'node:assert/strict';
import { test } from 'node:test';
import { compareStrings } from '../src/util.ts';

test('compareStrings returns -1, 0 or 1 by code-unit order', () => {
  assert.equal(compareStrings('a', 'b'), -1);
  assert.equal(compareStrings('b', 'a'), 1);
  assert.equal(compareStrings('a', 'a'), 0);
  assert.equal(compareStrings('', 'a'), -1);
  assert.equal(compareStrings('ab', 'a'), 1);
});

test('compareStrings is locale-independent (uppercase sorts before lowercase)', () => {
  assert.equal(compareStrings('B', 'a'), -1);
  assert.equal(compareStrings('a', 'B'), 1);
  assert.deepEqual(['b', 'A', 'a', 'B', '_', '1'].sort(compareStrings), ['1', 'A', 'B', '_', 'a', 'b']);
});
