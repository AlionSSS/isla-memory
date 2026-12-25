import assert from 'node:assert/strict';
import { test } from 'node:test';
import { generateAccessToken } from '../src/utils/token.ts';

test('generateAccessToken produces URL-safe high-entropy tokens', () => {
  const first = generateAccessToken();
  const second = generateAccessToken();
  assert.equal(first.length, 43);
  assert.match(first, /^[A-Za-z0-9_-]+$/);
  assert.notEqual(first, second);
  assert.equal(generateAccessToken(16).length, 22);
});
