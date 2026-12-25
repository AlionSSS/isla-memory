import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { revision as datasetRevision } from './groupassist-data.mjs';
import { confirmationPlan } from './groupassist-supplement.mjs';

const protocol = 'groupassist-candidate-support-v1';
const splits = ['development', 'heldout'];
const labels = ['direct', 'contextual', 'contradiction', 'unsupported', 'unclear'];
const heldoutQuestionsPerGroup = 4;
const extraDevelopmentQuestions = 12;
const contextRadius = 2;
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const byHash = (rows, key) => rows.map(row => [digest([protocol, key(row)]), row])
  .sort(([a], [b]) => a.localeCompare(b)).map(([, row]) => row);

export function annotationDirectory({ mustBeNew = false } = {}) {
  const root = process.env.LOCALAPPDATA;
  assert.ok(root && isAbsolute(root), 'LOCALAPPDATA must be an absolute path');
  const output = resolve(root, 'isla-memory', protocol);
  if (mustBeNew) assert.ok(!existsSync(output), 'Annotation directory already exists; existing work will not be overwritten');
  return output;
}

export function annotationPacket(groups, split, evaluate, revision) {
  assert.ok(splits.includes(split));
  const { budget, rule } = confirmationPlan;
  let recovered = 0;
  const ready = groups.map(group => {
    const cases = new Map(group.cases.map(row => [row.iid, row]));
    assert.equal(cases.size, group.cases.length);
    const rows = evaluate(group).flatMap(row => {
      const question = cases.get(row.iid);
      assert.ok(question, 'Evaluator returned an unknown question');
      const { baseline, [rule]: neighbor } = row.rankings[budget];
      const proposals = neighbor.filter(turn => !baseline.includes(turn));
      return proposals.length ? [{ question, proposals, group, ...(split === 'development' && {
        recovered: proposals.filter(turn => row.gold.includes(turn)).length }) }] : [];
    });
    return byHash(rows, row => row.question.iid);
  });
  let selected;
  if (split === 'development') {
    const all = byHash(ready.flat(), row => row.question.iid);
    const matched = all.filter(row => row.recovered);
    recovered = matched.reduce((sum, row) => sum + row.recovered, 0);
    selected = [...matched, ...all.filter(row => !row.recovered).slice(0, extraDevelopmentQuestions)];
  } else {
    assert.ok(ready.every(rows => rows.length >= heldoutQuestionsPerGroup), 'Insufficient proposals in a heldout group');
    selected = ready.flatMap(rows => rows.slice(0, heldoutQuestionsPerGroup));
  }

  const entries = selected.flatMap(({ question, proposals, group }) => proposals.map(turn => {
    const { history } = group;
    const index = history.findIndex(row => row.turn === turn);
    assert.ok(index >= 0 && turn < question.cutoff, 'Annotation candidate crossed group or cutoff');
    const context = history.slice(Math.max(0, index - contextRadius), index + contextRadius + 1)
      .filter(row => row.turn < question.cutoff).map(({ turn, speaker, content }) => ({ turn, speaker, content }));
    return { task: { id: digest([protocol, revision, split, group.group, question.iid, turn]).slice(0, 24),
      question: question.text, candidateTurn: turn, context }, label: null, evidenceTurns: [] };
  }));
  const items = byHash(entries, row => row.task.id);
  assert.equal(new Set(items.map(row => row.task.id)).size, items.length, 'Duplicate annotation key');
  return { packet: { protocol, revision, split, items },
    stats: { groups: new Set(selected.map(row => row.group.group)).size, questions: selected.length,
      candidates: items.length, ...(split === 'development' && { recoveredAnchors: recovered }) } };
}

export function taskDigest(packet) {
  return digest([packet.protocol, packet.revision, packet.split, packet.items.map(row => row.task)]);
}

export function validateAnnotations(packet, manifest, split) {
  assert.ok(packet?.protocol === protocol && manifest?.protocol === protocol &&
    packet.split === split && packet.revision === manifest.revision && splits.includes(split), 'Wrong annotation packet');
  assert.ok(Array.isArray(packet.items) && taskDigest(packet) === manifest.tasks?.[split], 'Annotation tasks were modified');
  const decisions = Object.fromEntries(labels.map(label => [label, 0]));
  let pending = 0;
  for (const [index, row] of packet.items.entries()) {
    const { task, label, evidenceTurns } = row;
    const message = `Invalid annotation at row ${index + 1}`;
    assert.ok((label === null || labels.includes(label)) && Array.isArray(evidenceTurns), message);
    const visible = new Set(task.context.map(item => item.turn));
    assert.ok(new Set(evidenceTurns).size === evidenceTurns.length && evidenceTurns.every(turn => visible.has(turn)), message);
    if (label === null) {
      assert.ok(evidenceTurns.length === 0, message);
      pending++;
      continue;
    }
    if (['direct', 'contextual', 'contradiction'].includes(label)) {
      assert.ok(evidenceTurns.includes(task.candidateTurn), message);
      if (label === 'direct') assert.equal(evidenceTurns.length, 1, message);
      if (label === 'contextual') assert.ok(evidenceTurns.length > 1, message);
    } else assert.ok(evidenceTurns.length === 0, message);
    decisions[label]++;
  }
  return { candidates: packet.items.length, labeled: packet.items.length - pending, pending, decisions };
}

export function writeAnnotations(output, { revision, development, heldout, evaluate }) {
  const dev = annotationPacket(development, 'development', evaluate, revision);
  assert.equal(dev.stats.recoveredAnchors, 13, 'Development replay disagrees with confirmed gains');
  console.error('GroupAssistBench annotation development sampling complete');
  const hold = annotationPacket(heldout, 'heldout', evaluate, revision);
  const manifest = { protocol, revision, tasks: { development: taskDigest(dev.packet), heldout: taskDigest(hold.packet) } };
  const packets = { development: dev.packet, heldout: hold.packet };
  for (const split of splits) validateAnnotations(packets[split], manifest, split);
  mkdirSync(output);
  const write = (name, value) => writeFileSync(join(output, `${name}.json`), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
  for (const split of splits) write(split, packets[split]);
  write('manifest', manifest);
  return { output, development: dev.stats, heldout: hold.stats };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const [split = 'development', ...rest] = process.argv.slice(2);
  assert.ok(splits.includes(split) && rest.length === 0, 'Choose development or heldout');
  const output = annotationDirectory();
  const read = name => {
    try { return JSON.parse(readFileSync(join(output, `${name}.json`), 'utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error(`Cannot read annotation ${name}.json as UTF-8 JSON`); }
  };
  const manifest = read('manifest');
  assert.equal(manifest.revision, datasetRevision, 'Unexpected annotation source revision');
  console.log(JSON.stringify({ split, ...validateAnnotations(read(split), manifest, split) }, null, 2));
}
