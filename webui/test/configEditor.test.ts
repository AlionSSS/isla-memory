import assert from 'node:assert/strict';
import test from 'node:test';
import type { ConfigResponse, OnnxEmbeddingModelOption } from '../src/types.ts';
import {
  type ConfigStorageAdapter,
  createConfigEditor,
  embeddingDimensionConstraints,
  findOnnxModelByDir,
  validateEmbeddingDimensionValue,
  validateOnnxModelSelection,
} from '../src/utils/configEditor.ts';

const SAMPLE_ONNX_MODELS: readonly OnnxEmbeddingModelOption[] = [
  {
    id: 'bge-small-zh-v1.5',
    label: 'BGE Small ZH v1.5 (quantized)',
    dimensions: 512,
    pooling: 'cls',
    modelDir: 'D:/isla-memory/data/models/bge-small-zh-v1.5',
    downloaded: false,
  },
  {
    id: 'bge-m3-int8',
    label: 'BGE M3 INT8',
    dimensions: 1024,
    pooling: 'cls',
    modelDir: 'D:/isla-memory/data/models/bge-m3-int8',
    downloaded: true,
  },
];

function createMemoryAdapter(initial: {
  globalFile?: Record<string, unknown>;
  botOverrides?: Record<string, Record<string, unknown>>;
  inheritedByBot?: Record<string, Record<string, unknown>>;
  onnxModels?: readonly OnnxEmbeddingModelOption[];
  failSave?: string;
} = {}) {
  let globalFile = structuredClone(initial.globalFile ?? {});
  const botOverrides = new Map<string, Record<string, unknown>>(
    Object.entries(initial.botOverrides ?? {}).map(([k, v]) => [k, structuredClone(v)]),
  );
  const inheritedByBot = initial.inheritedByBot ?? {};
  const onnxModels = initial.onnxModels ?? SAMPLE_ONNX_MODELS;
  const savedGlobals: Record<string, unknown>[] = [];
  const savedBots: Array<{ botId: string; payload: Record<string, unknown> }> = [];

  const adapter: ConfigStorageAdapter = {
    async load(botId) {
      const response: ConfigResponse = {
        globalFile: structuredClone(globalFile),
        onnxPackageAvailable: true,
        onnxModels: structuredClone(onnxModels),
        ...(botId
          ? {
              bot: { botId, platform: 'qq', accountId: '10001' },
              botFileOverride: structuredClone(botOverrides.get(botId) ?? {}),
              inheritedConfig: structuredClone(inheritedByBot[botId] ?? globalFile),
              effectiveConfig: structuredClone({
                ...(inheritedByBot[botId] ?? globalFile),
                ...(botOverrides.get(botId) ?? {}),
              }),
            }
          : {}),
      };
      return response;
    },
    async saveGlobal(payload) {
      if (initial.failSave) throw new Error(initial.failSave);
      globalFile = structuredClone(payload);
      savedGlobals.push(structuredClone(payload));
    },
    async saveBot(botId, payload) {
      if (initial.failSave) throw new Error(initial.failSave);
      botOverrides.set(botId, structuredClone(payload));
      savedBots.push({ botId, payload: structuredClone(payload) });
    },
  };

  return { adapter, savedGlobals, savedBots };
}

test('load, edit nested fields, track dirty state, and reset baseline', async () => {
  const { adapter } = createMemoryAdapter({
    globalFile: { timeZone: 'Asia/Shanghai', episodeRetention: { maxDays: 90 } },
  });
  const editor = createConfigEditor(adapter);
  let notifications = 0;
  const unsubscribe = editor.subscribe(() => {
    notifications += 1;
  });

  const loadRes = await editor.load('global', null);
  assert.equal(loadRes.ok, true);
  assert.equal(editor.getSnapshot().isDirty, false);
  assert.equal(editor.getField(['episodeRetention', 'maxDays']), 90);

  editor.setField(['episodeRetention', 'maxDays'], 120);
  assert.equal(editor.getSnapshot().isDirty, true);
  assert.equal(editor.getField(['episodeRetention', 'maxDays']), 120);

  // Empty string / undefined prunes leaf key cleanly
  editor.setField(['timeZone'], '');
  assert.equal(editor.getField(['timeZone']), undefined);
  assert.equal(Object.hasOwn(editor.getSnapshot().draft, 'timeZone'), false);

  editor.reset();
  assert.equal(editor.getSnapshot().isDirty, false);
  assert.equal(editor.getField(['timeZone']), 'Asia/Shanghai');
  assert.equal(editor.getField(['episodeRetention', 'maxDays']), 90);
  assert.ok(notifications > 0);

  unsubscribe();
  editor.dispose();
});

test('bot LLM override lifecycle: inherited preview, safe seeding, and clear', async () => {
  const { adapter } = createMemoryAdapter({
    globalFile: {
      extractorLlm: {
        mode: 'openai',
        model: 'gpt-4o-mini',
        apiKey: '',
        apiKeyMask: { configured: true, hint: 'sk-***' },
      },
      embedding: {
        mode: 'custom_provider',
        dimensions: 512,
      },
    },
    botOverrides: { qq_10001: {} },
  });
  const editor = createConfigEditor(adapter);
  await editor.load('bot', 'qq_10001');

  const initialLlm = editor.getLlmCardView('extractorLlm');
  assert.equal(initialLlm.overridden, false);
  assert.equal(initialLlm.displayValue.model, 'gpt-4o-mini');
  assert.match(initialLlm.summary, /openai · gpt-4o-mini/);

  // Starting override clones inherited value, strips apiKeyMask and empty apiKey
  editor.startLlmOverride('extractorLlm');
  const overriddenLlm = editor.getLlmCardView('extractorLlm');
  assert.equal(overriddenLlm.overridden, true);
  assert.equal(overriddenLlm.displayValue.model, 'gpt-4o-mini');
  assert.equal('apiKeyMask' in overriddenLlm.displayValue, false);
  assert.equal('apiKey' in overriddenLlm.displayValue, false);

  // Starting override on custom_provider embedding resets to disabled
  editor.startLlmOverride('embedding');
  const overriddenEmb = editor.getLlmCardView('embedding');
  assert.equal(overriddenEmb.overridden, true);
  assert.deepEqual(overriddenEmb.displayValue, { mode: 'disabled' });

  // Clearing override restores inherited read-only preview
  editor.clearLlmOverride('extractorLlm');
  assert.equal(editor.getLlmCardView('extractorLlm').overridden, false);
  editor.dispose();
});

test('form <-> JSON round-trip blocks malformed JSON and preserves arbitrary stage LLM keys', async () => {
  const { adapter, savedGlobals } = createMemoryAdapter({
    globalFile: {
      timeZone: 'Asia/Shanghai',
      episodeLlm: { mode: 'openai', model: 'stage1-mini' },
    },
  });
  const editor = createConfigEditor(adapter);
  await editor.load('global', null);

  assert.equal(editor.toggleRawMode().ok, true);
  assert.equal(editor.getSnapshot().rawMode, true);

  // Syntax error blocks switching back to form
  editor.setJsonText('{ invalid');
  const badSyntax = editor.toggleRawMode();
  assert.equal(badSyntax.ok, false);
  assert.match(badSyntax.error ?? '', /JSON 语法无效/);
  assert.equal(editor.getSnapshot().rawMode, true);

  // Non-object top-level JSON blocks switching back to form
  editor.setJsonText('["not-an-object"]');
  const badRoot = editor.toggleRawMode();
  assert.equal(badRoot.ok, false);
  assert.match(badRoot.error ?? '', /JSON 对象/);

  // Valid JSON applies back to draft and keeps stage-specific LLM untouched
  editor.setJsonText(
    JSON.stringify({
      timeZone: 'UTC',
      episodeLlm: { mode: 'openai', model: 'stage1-mini' },
      semanticLlm: { mode: 'openai', model: 'stage2-pro' },
    }),
  );
  assert.equal(editor.toggleRawMode().ok, true);
  assert.equal(editor.getSnapshot().rawMode, false);
  assert.equal(editor.getField(['timeZone']), 'UTC');
  assert.deepEqual(editor.getField(['semanticLlm']), { mode: 'openai', model: 'stage2-pro' });

  const saveRes = await editor.save();
  assert.equal(saveRes.ok, true);
  assert.equal(savedGlobals.length, 1);
  assert.deepEqual(savedGlobals[0]?.semanticLlm, { mode: 'openai', model: 'stage2-pro' });
  assert.equal(editor.getSnapshot().isDirty, false);
  editor.dispose();
});

test('save enforces shared embedding constraints and reloads fresh snapshot on success', async () => {
  const { adapter, savedBots } = createMemoryAdapter({
    botOverrides: { qq_10001: {} },
  });
  const editor = createConfigEditor(adapter);
  await editor.load('bot', 'qq_10001');

  // Invalid cloud dimensions
  editor.setField(['embedding'], { mode: 'cloud', model: 'text-emb', dimensions: 128 });
  const badCloud = await editor.save();
  assert.equal(badCloud.ok, false);
  assert.match(badCloud.error ?? '', /256–4096/);
  assert.equal(savedBots.length, 0);

  // Invalid ONNX model mismatch
  editor.setField(['embedding'], {
    mode: 'onnx',
    modelDir: SAMPLE_ONNX_MODELS[0]!.modelDir,
    dimensions: 1024,
  });
  const badOnnx = await editor.save();
  assert.equal(badOnnx.ok, false);
  assert.match(badOnnx.error ?? '', /512/);
  assert.equal(savedBots.length, 0);

  // Valid ONNX model persists and clears dirty state
  editor.setField(['embedding'], {
    mode: 'onnx',
    modelDir: SAMPLE_ONNX_MODELS[0]!.modelDir,
    dimensions: 512,
    pooling: 'cls',
  });
  const okRes = await editor.save();
  assert.equal(okRes.ok, true);
  assert.equal(savedBots.length, 1);
  assert.equal(savedBots[0]?.botId, 'qq_10001');
  assert.equal(editor.getSnapshot().isDirty, false);
  assert.ok(editor.getSnapshot().statusMessage);

  // Marking downloaded updates derived onnxModels view
  assert.equal(editor.getSnapshot().onnxModels[0]?.downloaded, false);
  editor.markModelDownloaded('bge-small-zh-v1.5');
  assert.equal(editor.getSnapshot().onnxModels[0]?.downloaded, true);
  editor.dispose();
});

test('stale load responses are discarded when switching scope/bot', async () => {
  let resolveFirst!: (value: ConfigResponse) => void;
  let callCount = 0;
  const adapter: ConfigStorageAdapter = {
    load(botId) {
      callCount += 1;
      if (callCount === 1) {
        return new Promise<ConfigResponse>((resolve) => {
          resolveFirst = resolve;
        });
      }
      return Promise.resolve({
        globalFile: { timeZone: 'UTC' },
        bot: botId ? { botId, platform: 'qq', accountId: '2' } : undefined,
        botFileOverride: { timeZone: 'Asia/Tokyo' },
        inheritedConfig: { timeZone: 'UTC' },
      });
    },
    async saveGlobal() {},
    async saveBot() {},
  };

  const editor = createConfigEditor(adapter);
  const firstPromise = editor.load('global', null);
  const secondPromise = editor.load('bot', 'qq_2');
  await secondPromise;

  // Now resolve the stale first request — must not overwrite the newer bot state
  resolveFirst({ globalFile: { timeZone: 'STALE' } });
  await firstPromise;

  assert.equal(editor.getSnapshot().scope, 'bot');
  assert.equal(editor.getField(['timeZone']), 'Asia/Tokyo');
  editor.dispose();
});

test('shared embedding constraint helpers match Core bounds', () => {
  assert.deepEqual(embeddingDimensionConstraints('onnx').allowed, [512, 1024]);
  assert.equal(embeddingDimensionConstraints('cloud').min, 256);
  assert.equal(embeddingDimensionConstraints('cloud').max, 4096);
  assert.equal(validateEmbeddingDimensionValue('cloud', 1536), null);
  assert.notEqual(validateEmbeddingDimensionValue('onnx', 768), null);
  assert.equal(
    findOnnxModelByDir(SAMPLE_ONNX_MODELS, 'd:\\isla-memory\\data\\models\\bge-small-zh-v1.5\\')?.id,
    'bge-small-zh-v1.5',
  );
  assert.equal(
    validateOnnxModelSelection(SAMPLE_ONNX_MODELS, SAMPLE_ONNX_MODELS[1]!.modelDir, 1024),
    null,
  );
});
