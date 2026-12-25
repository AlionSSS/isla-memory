import assert from 'node:assert/strict';
import { test } from 'node:test';
import { startInterval, startSelfScheduled } from '../dist/common/async.js';

test('startInterval runs on a fixed interval and stops on demand', t => {
  t.mock.timers.enable({ apis: ['setInterval'] });
  const warn = t.mock.method(process, 'emitWarning', () => {});
  let calls = 0;
  const stop = startInterval(20, () => { calls += 1; if (calls === 1) throw new Error('boom'); }, 'Demo interval');
  t.mock.timers.tick(19);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  assert.deepEqual(warn.mock.calls[0].arguments, ['Demo interval']);
  t.mock.timers.tick(20);
  assert.equal(calls, 2);
  stop();
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  assert.equal(warn.mock.callCount(), 1);
});

test('startSelfScheduled honors the initial delay and re-arms with the returned delay', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  const stop = startSelfScheduled(1_000, 50, () => {
    calls += 1;
    return calls === 1 ? 200 : 1_000;
  }, 'Demo loop');
  t.mock.timers.tick(49);
  assert.equal(calls, 0);
  t.mock.timers.tick(1);
  assert.equal(calls, 1);
  t.mock.timers.tick(199);
  assert.equal(calls, 1);
  t.mock.timers.tick(1);
  assert.equal(calls, 2);
  t.mock.timers.tick(999);
  assert.equal(calls, 2);
  t.mock.timers.tick(1);
  assert.equal(calls, 3);
  stop();
  t.mock.timers.tick(5_000);
  assert.equal(calls, 3);
});

test('startSelfScheduled warns and falls back to the default delay when a tick throws', t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const warn = t.mock.method(process, 'emitWarning', () => {});
  let calls = 0;
  const stop = startSelfScheduled(100, 10, () => {
    calls += 1;
    if (calls === 1) throw new Error('boom');
    return 100;
  }, 'Demo loop');
  t.mock.timers.tick(10);
  assert.equal(calls, 1);
  assert.deepEqual(warn.mock.calls[0].arguments, ['Demo loop']);
  t.mock.timers.tick(100);
  assert.equal(calls, 2);
  stop();
});
