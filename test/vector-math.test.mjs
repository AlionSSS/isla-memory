import assert from 'node:assert/strict';
import { test } from 'node:test';
import { dotInt8, int8Norm } from '../dist/vectors/vector-math.js';

/** SQLite int8 BLOBs arrive as Buffers, whose `vec[i]` would read unsigned bytes. */
const blob = (values) => Buffer.from(values.map((value) => value & 0xff));
const signed = (values) => Int8Array.from(values);

const a = [-1, 2, -128, 127, 0, -3];
const b = [3, -2, 1, -1, 9, 4];
const expectedDot = a.reduce((sum, value, i) => sum + value * b[i], 0);

test('dotInt8 reads Buffer bytes as signed and agrees with Int8Array', () => {
  assert.equal(dotInt8(signed(a), signed(b)), expectedDot);
  assert.equal(dotInt8(blob(a), blob(b)), expectedDot);
  assert.equal(dotInt8(blob(a), signed(b)), expectedDot);
  assert.equal(dotInt8(signed(a), blob(b)), expectedDot);
  assert.equal(dotInt8(blob([-1, 2]), blob([3, -2])), -7);
  assert.notEqual(dotInt8(blob([-1, 2]), blob([3, -2])), 255 * 3 + 2 * 254);
});

test('dotInt8 stops at the given dimension bound', () => {
  assert.equal(dotInt8(blob([-1, 2, -128]), blob([3, -2, 1]), 2), -7);
  assert.equal(dotInt8(blob([-1, 2]), blob([3, -2]), 0), 0);
});

test('int8Norm squares signed values for both representations', () => {
  const values = [-1, 2, -3, 4];
  assert.equal(int8Norm(signed(values)), Math.sqrt(30));
  assert.equal(int8Norm(blob(values)), Math.sqrt(30));
  assert.equal(int8Norm(blob(values), 2), Math.sqrt(5));
  assert.equal(int8Norm(blob([0, 0, 0])), 0);
});
