import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { register } from 'node:module';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const run = promisify(execFile);

// Register before the scenario imports the engine, so its lazy `import('usearch')` fails.
register(new URL('./usearch-unavailable-hooks.mjs', import.meta.url));

test('a missing native module degrades to the JS scan and warns once', { timeout: 90_000 }, async () => {
  const warnings = [];
  const emitWarning = process.emitWarning;
  process.emitWarning = (warning) => { warnings.push(warning); };
  let fallback;
  try {
    const { runScenario } = await import('./usearch-fallback-scenario.mjs');
    fallback = await runScenario();
  } finally {
    process.emitWarning = emitWarning;
  }

  assert.equal(fallback.cached, false, 'the native module must stay unloaded');
  assert.equal(fallback.diagnostics.loadFailed, true);
  assert.equal(fallback.diagnostics.firstScanMs, undefined, 'no native scan may run');
  assert.ok(fallback.diagnostics.loadMs >= 0);
  assert.match(String(fallback.failure), /simulated missing usearch native build/);
  assert.equal(warnings.length, 1, 'the degradation must be announced exactly once');
  assert.match(String(warnings[0]), /usearch native module unavailable/);
  assert.equal(fallback.stable, true, 'the JS fallback must be deterministic');
  assert.ok(fallback.result.items.some(hit => hit.id === 'a1'), 'the fixture must exercise vectors');

  const scenario = fileURLToPath(new URL('./usearch-fallback-scenario.mjs', import.meta.url));
  const { stdout } = await run(process.execPath, [scenario], {
    cwd: fileURLToPath(new URL('..', import.meta.url)),
    maxBuffer: 16 * 1024 * 1024,
  });
  const native = JSON.parse(stdout);
  assert.equal(native.cached, true, 'the comparison process must use the native module');
  assert.ok(native.diagnostics.firstScanMs > 0, 'the native arm must record its first scan');
  assert.equal(native.failure, null);
  assert.equal(native.stable, true);
  assert.deepEqual(fallback.result, native.result, 'the fallback must match the native path bit for bit');
});
