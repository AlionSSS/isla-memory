#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { exportSnapshot, importSnapshot } from './storage/snapshot.js';

const usage = 'Usage: isla-memory-snapshot <export|import> --data-dir <path> --bot-id <id> --snapshot <path>';

async function main(): Promise<void> {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    'data-dir': { type: 'string' }, 'bot-id': { type: 'string' }, snapshot: { type: 'string' },
    help: { type: 'boolean' },
  } });
  if (values.help) { console.log(usage); return; }
  const [command] = positionals;
  const dataDir = values['data-dir'];
  const botId = values['bot-id'];
  const snapshot = values.snapshot;
  if (positionals.length !== 1 || (command !== 'export' && command !== 'import') ||
      !dataDir?.trim() || !botId || !snapshot?.trim()) throw new Error(usage);
  const run = command === 'export' ? exportSnapshot : importSnapshot;
  console.log(JSON.stringify(await run(dataDir, botId, snapshot)));
}

try { await main(); }
catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}
