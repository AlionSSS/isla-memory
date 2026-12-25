import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { startReview } from '../../eval/ann/groupassist-review.mjs';

test('Local annotation review saves only validated decisions and rejects stale and foreign requests', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'isla-review-'));
  const protocol = 'groupassist-candidate-support-v1', revision = 'synthetic', split = 'development';
  const task = { id: 'one', question: 'Q', candidateTurn: 1, context: [{ turn: 1, speaker: 'A', content: 'A' }] };
  const packet = { protocol, revision, split, items: [{ task, label: null, evidenceTurns: [] }] };
  const manifest = { protocol, revision, tasks: { [split]: createHash('sha256')
    .update(JSON.stringify([protocol, revision, split, [task]])).digest('hex') } };
  const filename = join(dir, 'development.json');
  writeFileSync(filename, JSON.stringify(packet));
  writeFileSync(join(dir, 'manifest.json'), JSON.stringify(manifest));
  let service;
  try {
    service = await startReview(dir, { expectedRevision: revision });
    const { url } = service;
    const html = await (await fetch(url)).text();
    const token = html.match(/name="review-token" content="([0-9a-f]+)"/)[1];
    const auth = { 'X-Review-Token': token };
    assert.equal((await fetch(`${url}/packet`)).status, 403);
    assert.equal((await fetch(`${url}/heldout.json`, { headers: auth })).status, 404);
    const { version } = await (await fetch(`${url}/packet`, { headers: auth })).json();
    const save = (evidenceTurns, origin = url) => fetch(`${url}/decision`, { method: 'POST',
      headers: { ...auth, origin, 'Content-Type': 'application/json' },
      body: JSON.stringify({ version, id: task.id, label: 'direct', evidenceTurns }) });
    assert.equal((await save([1], 'http://example.invalid')).status, 403);
    assert.equal((await save([2])).status, 400);
    assert.equal((await save([1])).status, 200);
    assert.equal((await save([1])).status, 409);
    assert.deepEqual(JSON.parse(readFileSync(filename, 'utf8')).items, [{ task, label: 'direct', evidenceTurns: [1] }]);
  } finally {
    if (service) await new Promise(resolve => service.server.close(resolve));
    rmSync(filename, { force: true });
    rmSync(join(dir, 'manifest.json'), { force: true });
  }
});
