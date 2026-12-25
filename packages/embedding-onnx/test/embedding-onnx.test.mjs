import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { BotRegistry } from '../../../dist/engine/registry.js';
import { modelServer, prompts } from '../../../test/support/fake-model.mjs';
import {
  createOnnxEmbeddingPool,
  createOnnxEmbeddingProvider,
  parseHuggingFaceTokenizer,
} from '../dist/index.js';

async function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'isla-onnx-test-'));
  try {
    return await fn(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function withBlockedNetwork(fn, { allowLoopback = false } = {}) {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const url = new URL(input instanceof URL ? input.href : typeof input === 'string' ? input : input.url);
    if (allowLoopback && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return originalFetch(input, init);
    throw new Error('Network access is forbidden during pure-offline ONNX tests');
  };
  try {
    return await fn();
  } finally {
    globalThis.fetch = originalFetch;
  }
}

function createUnigramTokenizerJson() {
  return {
    normalizer: {
      type: 'Sequence',
      normalizers: [{ type: 'NFKC' }, { type: 'Strip' }],
    },
    pre_tokenizer: { type: 'Metaspace', replacement: '\u2581', add_prefix_space: true },
    post_processor: {
      type: 'TemplateProcessing',
      single: [
        { SpecialToken: { id: '<s>', type_id: 0 } },
        { Sequence: { id: 'A', type_id: 0 } },
        { SpecialToken: { id: '</s>', type_id: 0 } },
      ],
      special_tokens: {
        '<s>': { ids: [0] },
        '</s>': { ids: [2] },
      },
    },
    padding: { pad_id: 1, pad_token: '<pad>' },
    model: {
      type: 'Unigram',
      unk_id: 3,
      vocab: [
        ['<s>', 0],
        ['<pad>', 0],
        ['</s>', 0],
        ['<unk>', 0],
        ['\u2581', -1.0],
        ['深', -2.0],
        ['夜', -2.0],
        ['深夜', -0.4],
        ['咖啡', -0.5],
        ['馆', -1.5],
        ['hello', -0.6],
        ['\u2581hello', -0.3],
      ],
    },
  };
}

function createWordPieceTokenizerJson() {
  return {
    normalizer: { type: 'BertNormalizer', clean_text: true, lowercase: true, strip_accents: true },
    post_processor: {
      type: 'BertProcessing',
      cls: ['[CLS]', 101],
      sep: ['[SEP]', 102],
    },
    model: {
      type: 'WordPiece',
      unk_token: '[UNK]',
      continuing_subword_prefix: '##',
      vocab: {
        '[PAD]': 0,
        '[UNK]': 100,
        '[CLS]': 101,
        '[SEP]': 102,
        '加': 200,
        '班': 201,
        'type': 202,
        '##script': 203,
        'hi': 204,
      },
    },
  };
}

function writeOfflineModelDir(rootDir, name, opts = {}) {
  const modelDir = join(rootDir, name);
  mkdirSync(modelDir, { recursive: true });
  const onnxDir = opts.nestedOnnx ? join(modelDir, 'onnx') : modelDir;
  mkdirSync(onnxDir, { recursive: true });
  const modelFile = join(onnxDir, opts.modelName ?? 'model.onnx');
  const modelBytes = opts.large ? Buffer.alloc(160_000, opts.seed ?? 0x42) : Buffer.from(`fake-onnx-${name}-${opts.seed ?? 1}`);
  writeFileSync(modelFile, modelBytes);
  writeFileSync(
    join(modelDir, 'tokenizer.json'),
    JSON.stringify(opts.wordPiece ? createWordPieceTokenizerJson() : createUnigramTokenizerJson()),
  );
  return { modelDir, modelFile };
}

function float32ToFloat16Bits(value) {
  const buf = new ArrayBuffer(4);
  const f32 = new Float32Array(buf);
  const u32 = new Uint32Array(buf);
  f32[0] = value;
  const x = u32[0];
  const sign = (x >>> 16) & 0x8000;
  const exp = ((x >>> 23) & 0xff) - 127 + 15;
  const mant = (x >>> 13) & 0x03ff;
  if (exp <= 0) return sign;
  if (exp >= 31) return sign | 0x7c00;
  return sign | (exp << 10) | mant;
}

function makeFakeTensorClass() {
  return class FakeTensor {
    constructor(type, data, dims) {
      this.type = type;
      this.data = data;
      this.dims = dims;
    }
  };
}

function encodeTopicVector(tokenIds, hiddenDim) {
  const vec = new Float32Array(hiddenDim);
  const ids = tokenIds.map((x) => Number(x));
  const hasCoffee = ids.includes(8); // 咖啡
  const hasLate = ids.includes(7); // 深夜
  const hasHello = ids.includes(11) || ids.includes(10); // hello
  const hasOvertime = ids.includes(200) && ids.includes(201); // 加班
  if (hasCoffee || hasLate) {
    vec[0] = 0.9;
    vec[1] = hasLate ? 0.35 : 0.1;
  } else if (hasHello) {
    vec[1] = 0.85;
    vec[2] = 0.4;
  } else if (hasOvertime) {
    vec[2] = 0.92;
    vec[3] = 0.3;
  } else {
    let acc = 0;
    for (const id of ids) acc += id + 1;
    vec[4] = (acc % 97) + 1;
  }
  // High-dimension signal visible when migrating 512d -> 1024d
  if (hiddenDim >= 600) {
    vec[520] = hasCoffee ? 0.45 : 0.05;
  }
  return vec;
}

function createMockRuntime(config = {}) {
  const FakeTensor = makeFakeTensorClass();
  const state = {
    creates: 0,
    releases: 0,
    runs: 0,
    activeRuns: 0,
    maxConcurrentRuns: 0,
    releaseWhileRunning: false,
    loadedPaths: [],
    lastFeeds: null,
  };
  const hiddenDim = config.hiddenDim ?? 1024;
  const inputNames = config.inputNames ?? ['input_ids', 'attention_mask'];
  const outputName = config.outputName ?? 'last_hidden_state';

  const runtime = {
    Tensor: FakeTensor,
    InferenceSession: {
      async create(modelPath) {
        if (config.createDelayMs) await delay(config.createDelayMs);
        state.creates++;
        state.loadedPaths.push(modelPath);
        let released = false;
        return {
          inputNames,
          outputNames: [outputName],
          async run(feeds) {
            if (released) throw new Error('InferenceSession used after release');
            state.runs++;
            state.activeRuns++;
            if (state.activeRuns > state.maxConcurrentRuns) {
              state.maxConcurrentRuns = state.activeRuns;
            }
            state.lastFeeds = feeds;
            try {
              if (config.onRun) await config.onRun(feeds, state);
              if (config.runDelayMs) await delay(config.runDelayMs);
              const [batchSize, seqLen] = feeds.input_ids.dims;
              if (config.customOutput) {
                return config.customOutput(batchSize, seqLen, feeds);
              }
              const data = new Float32Array(batchSize * seqLen * hiddenDim);
              for (let b = 0; b < batchSize; b++) {
                const start = b * seqLen;
                const rowIds = Array.from(feeds.input_ids.data.slice(start, start + seqLen));
                const vec = encodeTopicVector(rowIds, hiddenDim);
                // Put signal at token 0 (CLS) and token 1 (non-pad)
                data.set(vec, b * seqLen * hiddenDim);
                if (seqLen > 1) data.set(vec, (b * seqLen + 1) * hiddenDim);
              }
              return {
                [outputName]: { dims: [batchSize, seqLen, hiddenDim], data, type: 'float32' },
              };
            } finally {
              state.activeRuns--;
            }
          },
          async release() {
            if (state.activeRuns > 0) state.releaseWhileRunning = true;
            released = true;
            state.releases++;
          },
        };
      },
    },
  };
  return { runtime, state };
}

test('pure offline path checks and deterministic fingerprinting', async () => {
  await withTempDir(async (dir) => {
    await withBlockedNetwork(async () => {
      const { modelDir } = writeOfflineModelDir(dir, 'bge-m3', { nestedOnnx: true, large: true, seed: 7 });
      const pool = createOnnxEmbeddingPool();
      try {
        assert.throws(
          () => createOnnxEmbeddingProvider({ modelPath: 'https://huggingface.co/BAAI/bge-m3/model.onnx', dimensions: 512, pool }),
          /local filesystem path/,
        );
        assert.throws(
          () => createOnnxEmbeddingProvider({ modelPath: 'file:///tmp/model.onnx', dimensions: 512, pool }),
          /local filesystem path/,
        );
        assert.throws(
          () => createOnnxEmbeddingProvider({ modelDir: join(dir, 'missing'), dimensions: 512, pool }),
          /not found/,
        );

        const p512a = createOnnxEmbeddingProvider({ modelDir, dimensions: 512, pool });
        const p512b = createOnnxEmbeddingProvider({ modelDir, dimensions: 512, pool });
        const p1024 = createOnnxEmbeddingProvider({ modelDir, dimensions: 1024, pool });

        assert.equal(p512a.mode, 'custom_provider');
        assert.equal(p512a.destination, 'local');
        assert.equal(p512a.fingerprint, p512b.fingerprint);
        assert.notEqual(p512a.fingerprint, p1024.fingerprint);
        assert.ok(p512a.fingerprint.length <= 300);

        await p512a.dispose();
        await p512b.dispose();
        await p1024.dispose();
      } finally {
        await pool.disposeAll();
      }
    });
  });
});

test('Unigram and WordPiece tokenizers, pooling, FP16, Matryoshka truncation and fail-closed checks', async () => {
  const unigram = parseHuggingFaceTokenizer(createUnigramTokenizerJson());
  const uniBatch = unigram.tokenizeBatch(['深夜咖啡馆', 'hello'], 16);
  assert.equal(uniBatch.batchSize, 2);
  // Longest sentence ('深夜咖啡馆'): <s>(0), '▁'(4), '深夜'(7), '咖啡'(8), '馆'(9), </s>(2) -> seqLen = 6
  assert.equal(uniBatch.seqLen, 6);
  assert.deepEqual(uniBatch.inputIds.slice(0, 6), [0, 4, 7, 8, 9, 2]);
  // Short sentence padded with <pad>=1 and mask=0
  assert.deepEqual(uniBatch.inputIds.slice(6, 12), [0, 11, 2, 1, 1, 1]);
  assert.deepEqual(uniBatch.attentionMask.slice(6, 12), [1, 1, 1, 0, 0, 0]);

  const wordPiece = parseHuggingFaceTokenizer(createWordPieceTokenizerJson());
  const wpBatch = wordPiece.tokenizeBatch(['加班 TypeScript'], 16);
  assert.deepEqual(wpBatch.inputIds, [101, 200, 201, 202, 203, 102]);

  await withTempDir(async (dir) => {
    const { modelDir } = writeOfflineModelDir(dir, 'fp16-model');
    const pool = createOnnxEmbeddingPool();
    try {
      // Unigram 3D FP32 without token_type_ids: verify mean vs cls pooling & pad token exclusion
      const { runtime: uniRt, state: uniState } = createMockRuntime({
        hiddenDim: 1024,
        inputNames: ['input_ids', 'attention_mask'],
        customOutput(batchSize, seqLen) {
          const data = new Float32Array(batchSize * seqLen * 1024);
          for (let b = 0; b < batchSize; b++) {
            for (let t = 0; t < seqLen; t++) {
              const offset = (b * seqLen + t) * 1024;
              if (b === 1 && t >= 3) {
                data[offset] = 999; // padded token slots — must be excluded by attention_mask in mean pooling
              } else {
                data[offset] = t === 0 ? 1 : 0;
                data[offset + 1] = t === 0 ? 0 : 1;
              }
            }
          }
          return { last_hidden_state: { dims: [batchSize, seqLen, 1024], data, type: 'float32' } };
        },
      });
      const meanProvider = createOnnxEmbeddingProvider({
        modelDir,
        dimensions: 512,
        pooling: 'mean',
        normalize: true,
        runtime: uniRt,
        pool,
      });
      const clsProvider = createOnnxEmbeddingProvider({
        modelDir,
        dimensions: 512,
        pooling: 'cls',
        normalize: true,
        runtime: uniRt,
        pool,
      });
      const [, vMeanShort] = await meanProvider.embedBatch(['深夜咖啡馆', 'hello']);
      const [, vClsShort] = await clsProvider.embedBatch(['深夜咖啡馆', 'hello']);
      assert.equal(vMeanShort.length, 512);
      assert.equal('token_type_ids' in uniState.lastFeeds, false);
      // 'hello' has 3 real tokens (<s>, ▁hello, </s>): [1,0], [0,1], [0,1] -> mean = [1/3, 2/3] -> normalized ratio 1:2
      assert.ok(Math.abs(vMeanShort[1] - vMeanShort[0] * 2) < 1e-4, 'pad slots with 999 must be ignored in mean pooling');
      assert.ok(Math.abs(vClsShort[0] - 1) < 1e-4 && Math.abs(vClsShort[1]) < 1e-4, 'cls pooling reads token 0');
      let sq = 0;
      for (const x of vMeanShort) sq += x * x;
      assert.ok(Math.abs(Math.sqrt(sq) - 1) < 1e-4, 'output should be L2 normalized');

      // WordPiece 2D FP16 output with token_type_ids
      const { modelDir: bertDir } = writeOfflineModelDir(dir, 'bert-fp16', { wordPiece: true });
      const { runtime: fp16Rt, state: fp16State } = createMockRuntime({
        inputNames: ['input_ids', 'attention_mask', 'token_type_ids'],
        outputName: 'sentence_embedding',
        customOutput(batchSize) {
          const data = new Uint16Array(batchSize * 8);
          data[0] = float32ToFloat16Bits(3);
          data[1] = float32ToFloat16Bits(4);
          return {
            sentence_embedding: { dims: [batchSize, 8], data, type: 'float16' },
          };
        },
      });
      const fp16Provider = createOnnxEmbeddingProvider({
        modelDir: bertDir,
        dimensions: 4,
        normalize: true,
        runtime: fp16Rt,
        pool,
      });
      const [fp16Vec] = await fp16Provider.embedBatch(['加班 hi']);
      assert.equal('token_type_ids' in fp16State.lastFeeds, true);
      assert.ok(Math.abs(fp16Vec[0] - 0.6) < 1e-2);
      assert.ok(Math.abs(fp16Vec[1] - 0.8) < 1e-2);

      // Fail closed on zero-norm output
      const { runtime: zeroRt } = createMockRuntime({
        customOutput(batchSize) {
          return { last_hidden_state: { dims: [batchSize, 4], data: new Float32Array(batchSize * 4), type: 'float32' } };
        },
      });
      const zeroProvider = createOnnxEmbeddingProvider({ modelDir, dimensions: 4, runtime: zeroRt, pool });
      await assert.rejects(() => zeroProvider.embedBatch(['深夜']), /norm is zero/);
    } finally {
      await pool.disposeAll();
    }
  });
});

test('shared session pool, idle auto-release + reload, and native-safe mid-flight abort', async () => {
  await withTempDir(async (dir) => {
    await withBlockedNetwork(async () => {
      const { modelDir } = writeOfflineModelDir(dir, 'shared-bge-m3');
      const events = [];
      const pool = createOnnxEmbeddingPool({ onEvent: (e) => events.push(e) });
      let unblockRun;
      const runStarted = new Promise((resolve) => {
        // reassigned cleanly below
      });
      void runStarted;
      let notifyStarted;
      const startedPromise = new Promise((r) => { notifyStarted = r; });
      let gateActive = false;

      const { runtime, state } = createMockRuntime({
        createDelayMs: 15,
        async onRun() {
          if (gateActive) {
            notifyStarted();
            await new Promise((r) => { unblockRun = r; });
          }
        },
      });

      try {
        const handle512 = createOnnxEmbeddingProvider({
          modelDir,
          dimensions: 512,
          idleReleaseMs: 60,
          runtime,
          pool,
        });
        const handle1024 = createOnnxEmbeddingProvider({
          modelDir,
          dimensions: 1024,
          idleReleaseMs: 60,
          runtime,
          pool,
        });

        // Concurrent cold starts must share one InferenceSession load
        const [a, b] = await Promise.all([
          handle512.embedBatch(['深夜咖啡馆']),
          handle1024.embedBatch(['深夜咖啡馆']),
        ]);
        assert.equal(a[0].length, 512);
        assert.equal(b[0].length, 1024);
        assert.equal(state.creates, 1);
        assert.equal(handle512.getStats().handleCount, 2);

        // Wait for idle auto-release
        await delay(140);
        assert.equal(state.releases, 1);
        assert.equal(handle512.getStats().loaded, false);
        assert.equal(handle512.getStats().idleReleases, 1);

        // Next inference reloads transparently
        const [aAfter] = await handle512.embedBatch(['深夜咖啡馆']);
        assert.equal(state.creates, 2);
        assert.equal(handle512.getStats().loaded, true);
        assert.ok(Math.abs(aAfter[0] - a[0][0]) < 1e-6);

        // Abort mid-flight while disposing handle 1024 & releasing: release MUST wait for active native run
        gateActive = true;
        const ac = new AbortController();
        const abortedPromise = handle512.embedBatch(['hello'], ac.signal);
        await startedPromise;
        ac.abort(new Error('caller cancelled'));
        await assert.rejects(() => abortedPromise, /caller cancelled/);

        // Trigger disposal while run is still completing inside native runtime
        await handle1024.dispose();
        assert.equal(state.releases, 1, 'session stays alive while handle512 still attached');
        const dispose512 = handle512.dispose();
        await delay(20);
        assert.equal(state.releaseWhileRunning, false);
        assert.equal(state.releases, 1, 'must not call session.release() while inFlight > 0');

        unblockRun();
        await dispose512;
        assert.equal(state.releaseWhileRunning, false);
        assert.equal(state.releases, 2);
        assert.equal(pool.getStats().length, 0);
        assert.ok(events.some((e) => e.type === 'idle_release'));
      } finally {
        await pool.disposeAll();
      }
    });
  });
});

test('Core integration: multi-bot shared ONNX pool, idle release, and 512d -> 1024d hot swap offline', async (t) => {
  await withTempDir(async (dir) => {
    // The extractor endpoint is a loopback fixture; everything else stays network-free.
    await withBlockedNetwork(async () => {
      const { modelDir } = writeOfflineModelDir(dir, 'offline-bge-m3');
      const pool = createOnnxEmbeddingPool();
      const { runtime, state } = createMockRuntime({ hiddenDim: 1024 });

      const base512 = createOnnxEmbeddingProvider({
        modelDir,
        dimensions: 512,
        idleReleaseMs: 80,
        runtime,
        pool,
      });
      const shared512ForBotB = createOnnxEmbeddingProvider({
        modelDir,
        dimensions: 512,
        idleReleaseMs: 80,
        runtime,
        pool,
      });
      const upgraded1024 = createOnnxEmbeddingProvider({
        modelDir,
        dimensions: 1024,
        idleReleaseMs: 80,
        runtime,
        pool,
      });

      const models = await modelServer(t);
      const extractEpisodes = (body) => {
        const rows = prompts(body).userPrompt
          .split('\n')
          .filter((line) => line.startsWith('{'))
          .map((line) => JSON.parse(line))
          .filter((row) => !row.ctx);
        return JSON.stringify({
          episodes: rows.map((row) => ({
            topic: '深夜咖啡馆点冰美式',
            summary: '用户在深夜咖啡馆点了冰美式',
            outcome: 'resolved',
            salienceScore: 2,
            eventDateStart: '2026-12-08',
            eventDateEnd: '2026-12-08',
            participantIds: row.uid ? [row.uid] : [],
            sourceMessageIds: [row.id],
          })),
        });
      };

      const registry = new BotRegistry();
      try {
        await registry.init(
          join(dir, 'data'),
          {
            collection: { allowExternalCloudModels: false },
            extractorLlm: models.extract(extractEpisodes),
            embedding: base512,
            triggers: {
              pollIntervalMs: 10,
              recallGracePeriodMs: 0,
              groupMsgThreshold: 1,
              minGroupExtractCooldownMs: 0,
              extractOverlapMessages: 0,
            },
          },
          {
            botConfigOverrides: {
              'default_bot-b': { embedding: shared512ForBotB },
            },
          },
        );

        const botA = { platform: 'default', accountId: 'bot-a' };
        const botB = { platform: 'default', accountId: 'bot-b' };
        await registry.createRobot({ botId: 'default_bot-a', ...botA });
        await registry.createRobot({ botId: 'default_bot-b', ...botB });
        const engineA = await registry.getEngine(botA);
        const engineB = await registry.getEngine(botB);
        const now = Date.now();

        for (const [engine, bot, provider] of [[engineA, botA, base512], [engineB, botB, shared512ForBotB]]) {
          await engine.handleOneBotEvent({
            platform: bot.platform,
            self_id: bot.accountId,
            post_type: 'message',
            message_type: 'group',
            group_id: '10',
            user_id: '100',
            message_id: 'm1',
            time: now - 300_000,
            message: '今晚在深夜咖啡馆点冰美式',
          });
          const beforeBatches = provider.getStats().batches;
          let indexed = false;
          for (let i = 0; i < 200; i++) {
            const ctx = registry.createAccessContext(
              bot,
              { requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10' },
            );
            const probe = await engine.searchMemory(ctx, { keywords: ['深夜咖啡馆'] });
            if (provider.getStats().batches > beforeBatches && probe.items.some((m) => m.content.includes('深夜咖啡馆'))) {
              indexed = true;
              break;
            }
            await delay(15);
          }
          assert.equal(indexed, true, `expected ${bot.accountId} episode to be extracted and embedded`);
        }

        // Two bots shared one ONNX InferenceSession
        assert.equal(state.creates, 1);

        const ctxA = registry.createAccessContext(
          botA,
          { requesterId: '100', role: 'user', capabilities: ['read_memory'], messageType: 'group', chatId: '10' },
        );
        const ownerCtxA = registry.createAccessContext(
          botA,
          { requesterId: 'owner', role: 'bot_owner', capabilities: ['read_memory', 'write_governance'], messageType: 'group', chatId: '10' },
        );

        const batchesBeforeIdle = base512.getStats().batches;
        const resBeforeIdle = await engineA.searchMemory(ctxA, { keywords: ['深夜咖啡馆'] });
        assert.ok(resBeforeIdle.items.some((m) => m.content.includes('深夜咖啡馆')));
        assert.ok(base512.getStats().batches > batchesBeforeIdle);

        // Idle release unloads native session cleanly, then searchMemory transparently reloads it
        await delay(150);
        assert.equal(state.releases, 1);
        assert.equal(base512.getStats().loaded, false);

        const resAfterIdle = await engineA.searchMemory(ctxA, { keywords: ['深夜咖啡馆'] });
        assert.ok(resAfterIdle.items.some((m) => m.content.includes('深夜咖啡馆')));
        assert.equal(state.creates, 2);

        // Live M6-A 512d -> 1024d hot swap on the exact same offline ONNX session!
        await engineA.updateConfig(ownerCtxA, { embedding: upgraded1024 });
        let swapped = false;
        for (let i = 0; i < 120; i++) {
          const resDuring = await engineA.searchMemory(ctxA, { keywords: ['深夜咖啡馆'] });
          assert.ok(
            resDuring.items.some((m) => m.content.includes('深夜咖啡馆')),
            'must keep vector search uninterrupted during swap',
          );
          await delay(15);
          if (upgraded1024.getStats().batches >= 2) {
            swapped = true;
            break;
          }
        }
        assert.equal(swapped, true);
        assert.equal(state.creates, 2, '512d -> 1024d hot swap reuses the already loaded session');
      } finally {
        await registry.shutdownAll();
        await upgraded1024.dispose();
        await pool.disposeAll();
      }
      assert.equal(state.releases, 2);
      assert.equal(pool.getStats().length, 0);
    }, { allowLoopback: true });
  });
});

test('Core package stays free of ONNX dependencies and heavy optional payloads', () => {
  const corePkg = JSON.parse(readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'));
  assert.equal(corePkg.optionalDependencies, undefined);
  assert.equal(corePkg.dependencies['onnxruntime-node'], undefined);
  assert.equal(corePkg.dependencies['@isla-memory/embedding-onnx'], undefined);
  assert.deepEqual(corePkg.files, ['dist', 'README.md', 'LICENSE']);
});
