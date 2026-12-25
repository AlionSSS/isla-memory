import { createHash } from 'node:crypto';
import { createReadStream, createWriteStream, existsSync, mkdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { homedir, platform } from 'node:os';
import { dirname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

/**
 * Explicit model download used by hosts and the optional ONNX provider.
 *
 * Nothing here runs implicitly: the Core engine never downloads weights on its own.
 * A host may call {@link fetchEmbeddingModel} only after the user confirms the download,
 * keeping the runtime inference path offline and auditable.
 */

export interface EmbeddingModelFile {
  /** Relative path inside the model directory, always POSIX separators. */
  readonly path: string;
  readonly bytes: number;
  readonly sha256: string;
}

export interface EmbeddingModelManifest {
  readonly id: string;
  readonly label: string;
  readonly repo: string;
  readonly revision: string;
  readonly dimensions: number;
  readonly pooling: 'cls' | 'mean';
  readonly files: readonly EmbeddingModelFile[];
}

export const embeddingModels: readonly EmbeddingModelManifest[] = Object.freeze([
  Object.freeze({
    id: 'bge-small-zh-v1.5',
    label: 'BGE small zh v1.5 (512d, quantized ONNX)',
    repo: 'Xenova/bge-small-zh-v1.5',
    // Pinned commit so the recorded sizes and hashes cannot drift when the repo moves.
    revision: '75c43b069aac4d136ba6bc1122f995fedcfd2781',
    dimensions: 512,
    pooling: 'cls' as const,
    files: Object.freeze([
      Object.freeze({
        path: 'onnx/model_quantized.onnx',
        bytes: 24_010_842,
        sha256: '15b717c382bcb518ba457b93ea6850ede7f4f1cd8937454aa06972366cd19bcc',
      }),
      Object.freeze({
        path: 'tokenizer.json',
        bytes: 439_125,
        sha256: '48cea5d44424912a6fd1ea647bf4fe50b55ab8b1e5879c3275f80e339e8fae26',
      }),
    ]),
  }),
]);

export function embeddingModel(id: string): EmbeddingModelManifest {
  const found = embeddingModels.find((model) => model.id === id);
  if (!found) {
    throw new TypeError(`Unknown embedding model: ${id} (known: ${embeddingModels.map((model) => model.id).join(', ')})`);
  }
  return found;
}

/** Per-user model cache; overridable so tests and hosts can keep data inside their own directory. */
export function defaultModelRoot(): string {
  const base =
    platform() === 'win32'
      ? process.env.LOCALAPPDATA ?? join(homedir(), 'AppData', 'Local')
      : process.env.XDG_DATA_HOME ?? join(homedir(), '.local', 'share');
  return join(base, 'isla-memory', 'models');
}

export function defaultModelDir(id: string, root: string = defaultModelRoot()): string {
  return join(root, embeddingModel(id).id);
}

export interface FetchProgress {
  readonly file: string;
  readonly received: number;
  readonly total: number;
}

export interface FetchEmbeddingModelOptions {
  /** Target directory. Defaults to {@link defaultModelDir}. */
  readonly dir?: string;
  /** HuggingFace-compatible base, e.g. `https://hf-mirror.com`. Defaults to `https://huggingface.co`. */
  readonly endpoint?: string;
  /** Re-download even when a verified copy already exists. */
  readonly force?: boolean;
  readonly signal?: AbortSignal;
  readonly onProgress?: (progress: FetchProgress) => void;
}

export interface FetchEmbeddingModelResult {
  readonly id: string;
  readonly dir: string;
  readonly dimensions: number;
  readonly pooling: 'cls' | 'mean';
  readonly downloaded: readonly string[];
  readonly reused: readonly string[];
}

function sha256File(path: string): Promise<string> {
  return new Promise((resolveHash, reject) => {
    const hash = createHash('sha256');
    const stream = createReadStream(path);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('error', reject);
    stream.on('end', () => resolveHash(hash.digest('hex')));
  });
}

function safeTarget(dir: string, relative: string): string {
  if (!relative || isAbsolute(relative) || relative.includes('\\') || /(^|\/)\.\.(\/|$)/.test(relative)) {
    throw new TypeError(`Invalid model file path: ${relative}`);
  }
  const target = resolve(dir, ...relative.split('/'));
  const root = resolve(dir) + sep;
  if (!target.startsWith(root)) throw new TypeError(`Model file escapes its directory: ${relative}`);
  return target;
}

function endpointBase(endpoint: string | undefined, manifest: EmbeddingModelManifest): string {
  const base = (endpoint ?? 'https://huggingface.co').replace(/\/+$/, '');
  return `${base}/${manifest.repo}/resolve/${manifest.revision}`;
}

async function downloadFile(
  url: string,
  target: string,
  expected: EmbeddingModelFile,
  options: FetchEmbeddingModelOptions,
): Promise<void> {
  const temporary = `${target}.download`;
  mkdirSync(dirname(target), { recursive: true });
  try {
    const response = await fetch(url, {
      redirect: 'follow',
      ...(options.signal === undefined ? {} : { signal: options.signal }),
    });
    if (!response.ok || response.body === null) {
      throw new Error(`Model download failed: HTTP ${response.status} for ${expected.path}`);
    }
    const hash = createHash('sha256');
    let received = 0;
    const body = Readable.fromWeb(response.body as Parameters<typeof Readable.fromWeb>[0]);
    body.on('data', (chunk: Buffer) => {
      received += chunk.byteLength;
      hash.update(chunk);
      options.onProgress?.({ file: expected.path, received, total: expected.bytes });
    });
    await pipeline(body, createWriteStream(temporary));
    if (received !== expected.bytes) {
      throw new Error(`Model file size mismatch for ${expected.path}: expected ${expected.bytes}, received ${received}`);
    }
    const actual = hash.digest('hex');
    if (actual !== expected.sha256) {
      throw new Error(`Model file checksum mismatch for ${expected.path}: expected ${expected.sha256}, received ${actual}`);
    }
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

function verifyExisting(target: string, expected: EmbeddingModelFile): Promise<boolean> {
  if (!existsSync(target)) return Promise.resolve(false);
  if (statSync(target).size !== expected.bytes) return Promise.resolve(false);
  return sha256File(target).then((actual) => actual === expected.sha256);
}

/** Downloads and verifies one explicit manifest; exposed so hosts and tests can pin their own model set. */
export async function fetchManifest(
  manifest: EmbeddingModelManifest,
  options: FetchEmbeddingModelOptions = {},
): Promise<FetchEmbeddingModelResult> {
  const dir = resolve(options.dir ?? defaultModelDir(manifest.id));
  const base = endpointBase(options.endpoint, manifest);
  const downloaded: string[] = [];
  const reused: string[] = [];
  for (const file of manifest.files) {
    const target = safeTarget(dir, file.path);
    if (options.force !== true && (await verifyExisting(target, file))) {
      reused.push(file.path);
      continue;
    }
    await downloadFile(`${base}/${normalize(file.path).split(sep).join('/')}`, target, file, options);
    downloaded.push(file.path);
  }
  return { id: manifest.id, dir, dimensions: manifest.dimensions, pooling: manifest.pooling, downloaded, reused };
}

/** Downloads and verifies one known embedding model. Never called implicitly by the engine. */
export async function fetchEmbeddingModel(
  id: string,
  options: FetchEmbeddingModelOptions = {},
): Promise<FetchEmbeddingModelResult> {
  return fetchManifest(embeddingModel(id), options);
}
