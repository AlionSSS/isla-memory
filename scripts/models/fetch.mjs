#!/usr/bin/env node
// Explicit embedding-model download. The engine never calls this on its own;
// hosts invoke it only after the user confirms the download in their UI.
//
// Usage:
//   node scripts/models/fetch.mjs --list
//   node scripts/models/fetch.mjs bge-small-zh-v1.5
//   node scripts/models/fetch.mjs bge-small-zh-v1.5 --dir D:\models\bge --endpoint https://hf-mirror.com --force
import { embeddingModels, fetchEmbeddingModel } from '../../dist/llm/model-fetch.js';

const argv = process.argv.slice(2);
function takeValue(name) {
  const index = argv.indexOf(name);
  if (index === -1) return undefined;
  const value = argv[index + 1];
  if (value === undefined || value.startsWith('--')) {
    console.error(`${name} requires a value`);
    process.exit(1);
  }
  argv.splice(index, 2);
  return value;
}

if (argv.includes('--list')) {
  for (const model of embeddingModels) {
    const bytes = model.files.reduce((sum, file) => sum + file.bytes, 0);
    console.log(`${model.id}\t${model.dimensions}d\t${(bytes / 1024 / 1024).toFixed(1)} MB\t${model.label}`);
  }
  process.exit(0);
}

const id = argv.find((value) => !value.startsWith('--')) ?? 'bge-small-zh-v1.5';
const dir = takeValue('--dir');
const endpoint = takeValue('--endpoint');
const force = argv.includes('--force');
const lastPercent = new Map();

try {
  const result = await fetchEmbeddingModel(id, {
    ...(dir === undefined ? {} : { dir }),
    ...(endpoint === undefined ? {} : { endpoint }),
    force,
    onProgress({ file, received, total }) {
      const percent = total === 0 ? 100 : Math.floor((received / total) * 100);
      const previous = lastPercent.get(file) ?? -1;
      if (percent === 100 || percent - previous >= 10) {
        lastPercent.set(file, percent);
        console.log(`  ${file} ${percent}% (${received}/${total})`);
      }
    },
  });
  for (const file of result.reused) console.log(`reused ${file}`);
  for (const file of result.downloaded) console.log(`downloaded ${file}`);
  console.log(`\n${result.id} ready at ${result.dir} (${result.dimensions}d, ${result.pooling} pooling)`);
} catch (error) {
  console.error(`model fetch failed: ${error.message}`);
  process.exit(1);
}
