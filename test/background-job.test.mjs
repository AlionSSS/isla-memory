import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createBackgroundJob, createRetryBackoff } from '../dist/llm/background-job.js';

const delay = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 2_000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('condition not met in time');
    await delay(2);
  }
}

test('createRetryBackoff keeps the exponential formula and caps attempts', () => {
  const backoff = createRetryBackoff();
  assert.equal(backoff.ready('k', 0), true);
  assert.equal(backoff.get('k'), undefined);

  backoff.fail('k', 0);
  assert.deepEqual(backoff.get('k'), { attempts: 1, after: 1_000 });
  assert.equal(backoff.ready('k', 999), false);
  assert.equal(backoff.ready('k', 1_000), true);

  backoff.fail('k', 1_000);
  assert.deepEqual(backoff.get('k'), { attempts: 2, after: 3_000 });
  backoff.fail('k', 3_000);
  assert.deepEqual(backoff.get('k'), { attempts: 3, after: 7_000 });

  for (let attempt = 4; attempt <= 10; attempt++) backoff.fail('k', attempt * 1_000);
  // 10 attempts cap the delay at min(300_000, 1_000 * 2 ** 9 = 512_000).
  assert.deepEqual(backoff.get('k'), { attempts: 10, after: 10_000 + 300_000 });
  backoff.fail('k', 400_000);
  assert.deepEqual(backoff.get('k'), { attempts: 10, after: 400_000 + 300_000 });
});

test('createRetryBackoff honours custom caps and forgets keys', () => {
  const backoff = createRetryBackoff({ capMs: 4_000, maxAttempts: 3 });
  backoff.fail('a', 0);
  backoff.fail('a', 1_000);
  backoff.fail('a', 3_000);
  assert.deepEqual(backoff.get('a'), { attempts: 3, after: 7_000 });
  backoff.fail('a', 7_000);
  assert.deepEqual(backoff.get('a'), { attempts: 3, after: 11_000 });

  backoff.fail('b', 0);
  backoff.reset('a');
  assert.equal(backoff.get('a'), undefined);
  assert.notEqual(backoff.get('b'), undefined);
  backoff.clear();
  assert.equal(backoff.get('b'), undefined);
});

test('start() is idempotent and stop() ends the loop for good', async () => {
  let runs = 0;
  const job = createBackgroundJob({ enabled: () => true, intervalMs: () => 5, run: async () => { runs += 1; } });
  job.start();
  job.start();
  await waitFor(() => runs >= 1);
  job.stop();
  assert.equal(job.stopped, true);
  const settled = runs;
  await delay(60);
  assert.equal(runs, settled);
  job.start();
  await delay(30);
  assert.equal(runs, settled);
});

test('stop() aborts the in-flight run', async () => {
  let started = false;
  let aborted = false;
  const job = createBackgroundJob({
    enabled: () => true,
    intervalMs: () => 5,
    run: signal => new Promise(resolve => {
      started = true;
      signal.addEventListener('abort', () => { aborted = true; resolve(); }, { once: true });
    }),
  });
  job.start();
  await waitFor(() => started);
  job.stop();
  assert.equal(aborted, true);
});

test('restart() aborts the in-flight run and schedules again', async () => {
  let starts = 0;
  let aborts = 0;
  const job = createBackgroundJob({
    enabled: () => true,
    intervalMs: () => 30,
    run: signal => new Promise(resolve => {
      starts += 1;
      signal.addEventListener('abort', () => { aborts += 1; resolve(); }, { once: true });
    }),
  });
  job.start();
  await waitFor(() => starts === 1);
  job.restart();
  assert.equal(aborts, 1);
  await waitFor(() => starts === 2);
  job.stop();
});

test('a job that turns ineligible before its timer fires stays idle until restart()', async () => {
  let allowed = true;
  let runs = 0;
  const job = createBackgroundJob({ enabled: () => allowed, intervalMs: () => 5, run: async () => { runs += 1; } });
  job.start();
  await waitFor(() => runs === 1);
  allowed = false;
  await delay(40);
  assert.equal(runs, 1);
  allowed = true;
  job.restart();
  await waitFor(() => runs >= 2);
  job.stop();
});

test('unexpected failures are warned about and do not stop the loop', async () => {
  const warnings = [];
  const original = process.emitWarning;
  process.emitWarning = warning => { warnings.push(warning); };
  let runs = 0;
  const job = createBackgroundJob({
    enabled: () => true,
    intervalMs: () => 5,
    label: 'Demo job',
    run: async () => { runs += 1; throw new Error('boom'); },
  });
  try {
    job.start();
    await waitFor(() => runs >= 2 && warnings.length >= 1);
  } finally {
    job.stop();
    process.emitWarning = original;
  }
  assert.match(String(warnings[0]), /Demo job failed: Error: boom/);
});
