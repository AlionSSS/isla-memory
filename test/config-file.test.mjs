import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { loadBotOverridesFile, loadCoreConfigFile, overlayCoreConfig } from '../dist/config/config-file.js';
import { extractionDefaults, mergeConfig } from '../dist/config/config.js';

function scratch(t) {
  const parent = realpathSync(tmpdir());
  const root = mkdtempSync(join(parent, 'isla-config-file-'));
  t.after(() => {
    const resolved = realpathSync(root);
    assert.equal(dirname(resolved), parent);
    assert.match(relative(parent, resolved), /^isla-config-file-[a-z0-9]+$/i);
    rmSync(resolved, { recursive: true, force: true });
  });
  return root;
}

function writeConfig(dir, value, bom = false) {
  const body = JSON.stringify(value);
  writeFileSync(join(dir, 'isla-memory.config.json'), bom ? `\uFEFF${body}` : body);
}

test('a missing config file means no overrides', (t) => {
  assert.deepEqual(loadCoreConfigFile(scratch(t)), {});
});

test('a config file supplies capability settings, including a BOM-prefixed one', (t) => {
  const dir = scratch(t);
  writeConfig(dir, {
    triggers: { groupMsgThreshold: 3, dailyMaxLlmCalls: 25 },
    embedding: { mode: 'onnx', modelDir: '/models/bge', dimensions: 512 },
  }, true);
  const config = loadCoreConfigFile(dir);
  assert.equal(config.triggers.dailyMaxLlmCalls, 25);
  assert.equal(config.embedding.mode, 'onnx');
});

test('unknown keys and function-valued providers fail closed', (t) => {
  const unknown = scratch(t);
  writeConfig(unknown, { embeddingg: { mode: 'disabled' } });
  assert.throws(() => loadCoreConfigFile(unknown), /Unknown key "embeddingg"/);

  const custom = scratch(t);
  writeConfig(custom, { embedding: { mode: 'custom_provider' } });
  assert.throws(() => loadCoreConfigFile(custom), /custom_provider/);

  const invalid = scratch(t);
  mkdirSync(join(invalid, 'sub'), { recursive: true });
  writeFileSync(join(invalid, 'isla-memory.config.json'), '{ not json');
  assert.throws(() => loadCoreConfigFile(invalid), /Invalid Core config file/);
});

test('host overrides merge over file values without dropping sibling keys', () => {
  const merged = overlayCoreConfig(
    { triggers: { groupMsgThreshold: 15, dailyMaxLlmCalls: 100 }, retrieval: { rrfK: 60 } },
    { triggers: { groupMsgThreshold: 3 }, collection: { allowExternalCloudModels: true } },
  );
  assert.equal(merged.triggers.groupMsgThreshold, 3);
  assert.equal(merged.triggers.dailyMaxLlmCalls, 100);
  assert.equal(merged.retrieval.rrfK, 60);
  assert.equal(merged.collection.allowExternalCloudModels, true);
});

test('rollout templates only use keys this Core still accepts', (t) => {
  const dir = fileURLToPath(new URL('../docs/rollout/', import.meta.url));
  const templates = readdirSync(dir).filter((name) => name.endsWith('.json'));
  assert.ok(templates.length > 0, 'docs/rollout must keep at least one JSON template');
  const triggerKeys = new Set(Object.keys(extractionDefaults));
  for (const name of templates) {
    const raw = JSON.parse(readFileSync(join(dir, name), 'utf8').replace(/^\uFEFF/, ''));
    // The preflight script strips `_notes` before handing the file to Core; unknown top-level keys fail closed.
    const { _notes, ...config } = raw;
    const copy = scratch(t);
    writeConfig(copy, config);
    assert.doesNotThrow(() => loadCoreConfigFile(copy), `${name} has an unknown top-level key`);
    for (const key of Object.keys(config.triggers ?? {})) {
      assert.ok(triggerKeys.has(key), `${name} uses a retired triggers key: ${key}`);
    }
  }
});

test('F8 Plan B: legacy collection.blockedGroupIds / blockedPrivateChatIds fail closed with migration hint', (t) => {
  const dirGroup = scratch(t);
  writeConfig(dirGroup, { collection: { blockedGroupIds: ['99999'] } });
  assert.throws(
    () => loadCoreConfigFile(dirGroup),
    /collection\.blockedGroupIds has been removed.*ingestion/,
  );

  const dirPrivate = scratch(t);
  writeFileSync(
    join(dirPrivate, 'isla-memory.bots.json'),
    JSON.stringify({ isla: { collection: { blockedPrivateChatIds: ['12345'] } } }),
  );
  assert.throws(
    () => loadBotOverridesFile(dirPrivate),
    /collection\.blockedPrivateChatIds has been removed.*ingestion/,
  );

  const dirUnknown = scratch(t);
  writeConfig(dirUnknown, { collection: { unexpectedKey: true } });
  assert.throws(() => loadCoreConfigFile(dirUnknown), /Unknown key "collection\.unexpectedKey"/);

  assert.throws(
    () => mergeConfig({}, { collection: { blockedGroupIds: ['99999'] } }),
    /collection\.blockedGroupIds has been removed.*ingestion/,
  );
});

test('collection.allowExternalCloudModels defaults to true and respects explicit false', () => {
  assert.equal(mergeConfig({}, {}).collection.allowExternalCloudModels, true);
  assert.equal(mergeConfig({}, { collection: { allowExternalCloudModels: false } }).collection.allowExternalCloudModels, false);
});
