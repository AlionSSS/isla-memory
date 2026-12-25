#!/usr/bin/env node
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { seedDefaultOnnxEmbedding } from './webui/model-discovery.js';
import { startWebUiServer } from './webui/server.js';

function parseEnvBoolean(raw: string | undefined): boolean {
  if (!raw) return false;
  const normalized = raw.trim().toLowerCase();
  return normalized === '1' || normalized === 'true' || normalized === 'yes';
}

const { values } = parseArgs({
  options: {
    'data-dir': { type: 'string' },
    host: { type: 'string' },
    port: { type: 'string' },
    'base-path': { type: 'string' },
    token: { type: 'string' },
    'trust-proxy': { type: 'boolean' },
  },
});

const dataDir = values['data-dir'] ?? process.env.ISLA_MEMORY_DATA_DIR;
if (!dataDir) {
  console.error('Missing --data-dir <path> (or ISLA_MEMORY_DATA_DIR)');
  process.exit(2);
}

const host = values.host ?? process.env.ISLA_MEMORY_HOST ?? '127.0.0.1';
const portRaw = values.port ?? process.env.ISLA_MEMORY_PORT ?? '17422';
const port = Number(portRaw);
if (!Number.isInteger(port) || port < 0 || port > 65535) {
  console.error(`Invalid --port: ${portRaw}`);
  process.exit(2);
}

const basePath = values['base-path'] ?? process.env.ISLA_MEMORY_BASE_PATH ?? '';
const trustProxy = values['trust-proxy'] ?? parseEnvBoolean(process.env.ISLA_MEMORY_TRUST_PROXY);

let closing = false;
let handleRef: Awaited<ReturnType<typeof startWebUiServer>> | null = null;
const shutdown = async () => {
  if (closing) return;
  closing = true;
  try {
    await handleRef?.close();
  } finally {
    process.exit(0);
  }
};

const resolvedDataDir = resolve(dataDir);
const seededEmbedding = seedDefaultOnnxEmbedding(resolvedDataDir);
if (seededEmbedding) {
  console.log(
    `Default embedding enabled: onnx (${seededEmbedding.modelId}, ${seededEmbedding.dimensions}d at ${seededEmbedding.modelDir})`,
  );
}

const handle = await startWebUiServer({
  dataDir: resolvedDataDir,
  host,
  port,
  basePath,
  ...(values.token ? { adminToken: values.token } : {}),
  trustProxy,
  allowFirstRunSetup: true,
  enableShutdownEndpoint: true,
  onShutdownRequested: () => { void shutdown(); },
});
handleRef = handle;

console.log(`isla-memory server listening at ${handle.url} (API: ${handle.url}api/v1/)`);
if (handle.setupRequired) {
  console.log(`First-run setup required: open ${handle.url} from this machine (loopback) to set the admin access token.`);
} else if (handle.generatedToken) {
  console.log(`Generated one-time admin access token (saved hashed in .webui-auth.json):`);
  console.log(`  ${handle.generatedToken}`);
} else {
  console.log(`Admin auth source: ${handle.tokenSource}`);
}
if (handle.shutdownTokenPath) {
  console.log(`Shutdown token file: ${handle.shutdownTokenPath}`);
}

process.on('SIGINT', () => { void shutdown(); });
process.on('SIGTERM', () => { void shutdown(); });
