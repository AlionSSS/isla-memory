import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { annotationDirectory, validateAnnotations } from './groupassist-annotations.mjs';
import { revision } from './groupassist-data.mjs';

const host = '127.0.0.1';
const digest = text => createHash('sha256').update(text).digest('hex');
const idleMs = 2 * 60 * 60 * 1000;
const html = readFileSync(new URL('./groupassist-review.html', import.meta.url), 'utf8');

async function readDecision(request) {
  const chunks = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    assert.ok(bytes <= 4096);
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

export async function startReview(directory, { expectedRevision = revision } = {}) {
  const token = randomBytes(24).toString('hex');
  const filename = join(directory, 'development.json');
  const manifest = JSON.parse(readFileSync(join(directory, 'manifest.json'), 'utf8').replace(/^\uFEFF/, ''));
  assert.equal(manifest.revision, expectedRevision, 'Unexpected annotation source revision');
  const load = () => {
    const text = readFileSync(filename, 'utf8');
    const packet = JSON.parse(text.replace(/^\uFEFF/, ''));
    validateAnnotations(packet, manifest, 'development');
    assert.ok(packet.items.length, 'Empty annotation packet');
    return { packet, version: digest(text) };
  };
  load();
  let url;
  let timer;
  const keepAlive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => server.close(), idleMs).unref();
  };
  const server = createServer(async (request, response) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    response.setHeader('X-Frame-Options', 'DENY');
    const json = (code, value) => response.writeHead(code, { 'Content-Type': 'application/json' }).end(JSON.stringify(value));
    if (request.headers.host !== new URL(url).host || (request.headers.origin && request.headers.origin !== url)) {
      return json(403, { error: 'origin' });
    }
    if (request.url === '/' && request.method === 'GET') {
      keepAlive();
      return response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(html.replace('__REVIEW_TOKEN__', token));
    }
    if (request.headers['x-review-token'] !== token) return json(403, { error: 'token' });
    keepAlive();
    try {
      if (request.url === '/packet' && request.method === 'GET') return json(200, load());
      if (request.url !== '/decision' || request.method !== 'POST') return json(404, { error: 'route' });
      if (request.headers.origin !== url || request.headers['content-type'] !== 'application/json') {
        return json(403, { error: 'origin' });
      }
      let decision;
      try { decision = await readDecision(request); }
      catch { return json(400, { error: 'invalid request' }); }
      if (!decision || typeof decision !== 'object') return json(400, { error: 'invalid request' });
      const { version, id, label, evidenceTurns } = decision;
      const current = load();
      if (version !== current.version) return json(409, { error: 'stale packet' });
      const row = current.packet.items.find(item => item.task.id === id);
      if (!row) return json(400, { error: 'invalid task' });
      Object.assign(row, { label, evidenceTurns });
      try { validateAnnotations(current.packet, manifest, 'development'); }
      catch { return json(400, { error: 'invalid decision' }); }
      const text = JSON.stringify(current.packet, null, 2) + '\n';
      const temporary = join(directory, `development-${randomBytes(8).toString('hex')}.tmp`);
      writeFileSync(temporary, text, { flag: 'wx' });
      try { renameSync(temporary, filename); }
      finally { rmSync(temporary, { force: true }); }
      return json(200, { version: digest(text) });
    } catch {
      return json(500, { error: 'local packet unavailable' });
    }
  });
  await new Promise((ready, fail) => server.once('error', fail).listen(0, host, ready));
  url = `http://${host}:${server.address().port}`;
  server.once('close', () => clearTimeout(timer));
  keepAlive();
  return { server, url };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { url } = await startReview(annotationDirectory());
    console.log(url);
  } catch {
    console.error('Cannot open the validated development annotation packet. Run the annotation check first.');
    process.exitCode = 1;
  }
}
