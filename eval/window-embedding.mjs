import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';

const model = 'fixture-token-hash';
const dimensions = 1_024;
const segmenter = new Intl.Segmenter('zh-CN', { granularity: 'word' });
const aliases = [
  [/备用电源|备援供电装置/gu, 'backuppower'],
  [/断电|停电/gu, 'poweroutage'],
  [/改用|切换/gu, 'switchover'],
];

function vector(text) {
  let folded = text.normalize('NFKC').toLowerCase();
  for (const [pattern, canonical] of aliases) folded = folded.replace(pattern, ` ${canonical} `);
  const terms = new Set([...segmenter.segment(folded)].filter(part => part.isWordLike).map(part => part.segment));
  const result = Array(dimensions).fill(0);
  // No fixture labels or relevant document IDs are passed to the encoder.
  for (const term of terms) {
    const hash = createHash('sha256').update(term).digest();
    result[hash.readUInt16LE(0) % (dimensions - 1)] += hash[2] & 1 ? -1 : 1;
  }
  if (!result.some(Boolean)) result[dimensions - 1] = 1;
  return result;
}

export async function startWindowEmbedding() {
  const batches = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/embeddings') { res.writeHead(404).end(); return; }
    try {
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (payload.model !== model || !Array.isArray(payload.input) || payload.input.some(text => typeof text !== 'string')) {
        res.writeHead(400).end(); return;
      }
      batches.push(payload.input.length);
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ data: payload.input.map((text, index) => ({ index, embedding: vector(text) })) }));
    } catch { res.writeHead(500).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return {
    batches,
    config: { mode: 'cloud', model, dimensions, baseUrl: `http://127.0.0.1:${server.address().port}/v1` },
    close: () => new Promise(resolve => server.close(resolve)),
  };
}
