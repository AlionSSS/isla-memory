import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { annotationPacket, validateAnnotations } from '../../eval/ann/groupassist-annotations.mjs';
import { compareAnnotations, parseAnnotationBatch } from '../../eval/ann/groupassist-mimo.mjs';

const history = Array.from({ length: 8 }, (_, i) => ({ turn: i + 1, speaker: 'speaker', content: `message-${i + 1}` }));
const cases = Array.from({ length: 6 }, (_, i) => ({ iid: `item-${i + 1}`, text: `question-${i + 1}`, cutoff: 6 }));
const group = { group: 'group', history, cases };
const evaluate = gold => ({ cases }) => cases.map(({ iid }) => ({ iid, gold,
  rankings: { 20: { baseline: [2, 3], near2: [2, 3, 4, 5] } } }));

test('Annotation exports every recovered anchor and its peers, keeps heldout selection gold-blind, and excludes future turns', () => {
  const { packet, stats } = annotationPacket([group], 'development', evaluate([4]), 'revision');
  assert.deepEqual(stats, { groups: 1, questions: 6, candidates: 12, recoveredAnchors: 6 });
  assert.ok(packet.items.every(({ task }) => task.context.every(({ turn }) => turn < 6)));
  assert.ok(packet.items.every(({ task }) => Object.keys(task).sort().join(',') === 'candidateTurn,context,id,question'));
  const held = gold => annotationPacket([group], 'heldout', evaluate(gold), 'revision');
  assert.deepEqual(held([4]), held([5]));
  assert.equal(held([]).stats.questions, 4);
  assert.ok(held([]).packet.items.every(row => !packet.items.some(dev => dev.task.id === row.task.id)));
});

test('Annotation intake verifies frozen tasks and rejects evidence outside the supplied context', () => {
  const { packet } = annotationPacket([group], 'development', evaluate([4]), 'revision');
  const { protocol, revision, split, items } = packet;
  const manifest = { protocol, revision, tasks: { [split]: createHash('sha256')
    .update(JSON.stringify([protocol, revision, split, items.map(row => row.task)])).digest('hex') } };
  const check = () => validateAnnotations(packet, manifest, split);
  assert.equal(check().pending, 12);
  const row = items[0];
  row.label = 'contextual';
  row.evidenceTurns = [row.task.candidateTurn, 6];
  assert.throws(check, /Invalid annotation/);
  row.evidenceTurns = [row.task.candidateTurn, 3];
  assert.equal(check().decisions.contextual, 1);
  row.task.question = 'changed';
  assert.throws(check, /tasks were modified/);
});

test('Cloud annotation batch accepts out-of-order decisions but rejects duplicate or out-of-batch rows', () => {
  const a = { row: 2, label: 'contextual', evidenceTurns: [1, 2] };
  const b = { row: 3, label: 'unsupported', evidenceTurns: [] };
  assert.deepEqual(parseAnnotationBatch(JSON.stringify([b, a]), [1, 2]), [
    { index: 2, label: 'unsupported', evidenceTurns: [] },
    { index: 1, label: 'contextual', evidenceTurns: [1, 2] },
  ]);
  assert.throws(() => parseAnnotationBatch(JSON.stringify([a, a]), [1, 2]), /Invalid annotation row/);
  assert.throws(() => parseAnnotationBatch(JSON.stringify([a]), [2]), /Invalid annotation row/);
});

test('Model comparison separates label agreement, citation agreement and support decisions', () => {
  const task = id => ({ id });
  const ref = [{ task: task(1), label: 'contextual', evidenceTurns: [2, 3] },
    { task: task(2), label: 'unsupported', evidenceTurns: [] }, { task: task(3), label: null, evidenceTurns: [] }];
  const proposed = [{ ...ref[0], evidenceTurns: [2, 4] }, { ...ref[1], label: 'direct', evidenceTurns: [3] },
    { ...ref[2], label: 'unsupported' }];
  assert.deepEqual(compareAnnotations(ref, proposed), { compared: 2, labelMatches: 1, citationMatches: 0,
    support: { both: 1, referenceOnly: 0, proposedOnly: 1, neither: 0 },
    mismatches: [{ row: 2, reference: 'unsupported', proposed: 'direct' }] });
  assert.throws(() => compareAnnotations(ref, proposed.toReversed()), /IDs do not match/);
});
