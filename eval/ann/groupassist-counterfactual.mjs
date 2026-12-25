import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { annotationDirectory, taskDigest, validateAnnotations } from './groupassist-annotations.mjs';
import { batchSize, counterfactualCases, counterfactualRevision, scoreCounterfactual, supports } from './groupassist-counterfactual-cases.mjs';
import { annotateCandidates, mimo, promptVersion, readDevelopmentCalibration, siliconflow } from './groupassist-mimo.mjs';

const split = 'development';
const arms = { mimo, deepseek: siliconflow };
const [optIn, ...extra] = process.argv.slice(2);
assert.ok(optIn === '--allow-cloud-synthetic' && extra.length === 0, 'Explicit synthetic cloud opt-in required');
const keys = Object.fromEntries(Object.entries(arms).map(([arm, { keyEnv }]) => {
  assert.ok(process.env[keyEnv], `Set ${keyEnv} in the process environment`);
  return [arm, process.env[keyEnv]];
}));
const annotationDir = annotationDirectory();
const out = join(dirname(annotationDir), 'groupassist-counterfactual-v1');
mkdirSync(out, { recursive: true });

const cases = counterfactualCases();
const packet = { protocol: 'groupassist-candidate-support-v1', revision: counterfactualRevision, split, items: cases };
const manifest = { protocol: packet.protocol, revision: packet.revision, tasks: { [split]: taskDigest(packet) } };
assert.equal(validateAnnotations(packet, manifest, split).pending, 0);
const validate = items => validateAnnotations({ ...packet, items }, manifest, split);
const read = file => JSON.parse(readFileSync(file, 'utf8'));
function save(file, value) {
  const temp = `${file}.${randomBytes(8).toString('hex')}.tmp`;
  writeFileSync(temp, JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  try { renameSync(temp, file); }
  finally { rmSync(temp, { force: true }); }
}

async function run(name, provider) {
  const file = join(out, `${name}.json`);
  const metadata = { model: provider.model, promptVersion, batchSize, revision: counterfactualRevision, taskDigest: manifest.tasks[split] };
  const state = existsSync(file) ? read(file) : { ...metadata, splitBatches: [], decisions: [] };
  assert.ok(Object.entries(metadata).every(([key, value]) => state[key] === value), 'Synthetic checkpoint does not match tasks');
  const decisions = new Map(state.decisions.map(({ id, label, evidenceTurns }) => [id, { label, evidenceTurns }]));
  assert.equal(decisions.size, state.decisions.length);
  const items = cases.map(({ task }) => ({ task, label: null, evidenceTurns: [], ...decisions.get(task.id) }));
  assert.equal(validate(items).labeled, decisions.size);
  return annotateCandidates({ provider, apiKey: keys[name], items, validate, splitBatches: state.splitBatches, batchSize,
    checkpoint(rows) {
      state.decisions = rows.flatMap(({ task, label, evidenceTurns }) => label === null ? [] : [{ id: task.id, label, evidenceTurns }]);
      save(file, state);
    } });
}

const results = await Promise.allSettled(Object.entries(arms).map(async ([name, provider]) => [name, await run(name, provider)]));
if (results.some(result => result.status === 'rejected')) {
  for (const [i, result] of results.entries()) if (result.status === 'rejected') {
    const message = result.reason?.message ?? '';
    const safe = /^(?:HTTP \d+|Unexpected response model|Batch for rows \d+–\d+ failed: [\w ]+)$/u.test(message);
    console.error(`${Object.keys(arms)[i]} synthetic run failed${safe ? `: ${message}` : ''}; validated batches remain saved.`);
  }
  process.exitCode = 1;
} else {
  const { mimo: first, deepseek: second } = Object.fromEntries(results.map(result => result.value));
  assert.ok([first, second].every(rows => validate(rows).pending === 0));
  const measures = { mimo: scoreCounterfactual(cases, first), deepseek: scoreCounterfactual(cases, second),
    both: scoreCounterfactual(cases, first.map((row, i) => supports(row.label) && supports(second[i].label))) };
  const report = { revision: counterfactualRevision, promptVersion, batchSize, rows: cases.length,
    models: Object.fromEntries(Object.entries(arms).map(([name, provider]) => [name, provider.model])), ...measures };
  // Development packets are only read locally for regression, never passed to the cloud runner.
  if (['development.json', 'manifest.json', mimo.file, siliconflow.file].every(file => existsSync(join(annotationDir, file)))) {
    const sample = readDevelopmentCalibration(annotationDir);
    const score = allow => ({ kept: sample.filter(row => supports(row.gold) && allow(row)).length,
      falseAcceptRows: sample.filter(row => !supports(row.gold) && allow(row)).map(row => row.row) });
    report.localCalibration = { rows: sample.length, positives: sample.filter(row => supports(row.gold)).length,
      mimo: score(row => supports(row.mimo)), deepseek: score(row => supports(row.deepseek)),
      both: score(row => supports(row.mimo) && supports(row.deepseek)) };
  }
  const file = join(out, 'report.json');
  save(file, report);
  const compact = Object.fromEntries(Object.entries(measures).map(([arm, { mistakes, ...counts }]) => [arm, counts]));
  console.log(JSON.stringify({ output: file, ...compact, localCalibration: report.localCalibration }, null, 2));
}
