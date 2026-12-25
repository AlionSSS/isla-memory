import { createHash } from 'node:crypto';
import { closeSync, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import type { PoolingStrategy } from './types.js';

const MODEL_CANDIDATES = [
  'model.onnx',
  join('onnx', 'model.onnx'),
  'model_quantized.onnx',
  join('onnx', 'model_quantized.onnx'),
  'model_int8.onnx',
  join('onnx', 'model_int8.onnx'),
] as const;

const SAMPLE_BYTES = 65_536;

export interface ResolvedOfflineFiles {
  readonly modelPath: string;
  readonly tokenizerPath?: string;
  readonly modelId: string;
}

/** Reject remote/file URLs so offline ONNX weights never trigger implicit network downloads. */
export function assertLocalPath(raw: string, label: string): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new TypeError(`${label} must be a non-empty local path`);
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    throw new TypeError(`${label} must be a local filesystem path, not a URL: ${trimmed}`);
  }
  return resolve(trimmed);
}

function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function resolveOfflineModelFiles(options: {
  readonly modelDir?: string;
  readonly modelPath?: string;
  readonly tokenizerPath?: string;
  readonly hasCustomTokenizer: boolean;
  readonly modelId?: string;
}): ResolvedOfflineFiles {
  let modelPath: string;
  let baseDir: string;

  if (options.modelPath !== undefined) {
    modelPath = assertLocalPath(options.modelPath, 'modelPath');
    if (!isRegularFile(modelPath)) {
      throw new Error(`Offline ONNX model file not found: ${modelPath}`);
    }
    baseDir = options.modelDir !== undefined ? assertLocalPath(options.modelDir, 'modelDir') : dirname(modelPath);
    if (options.modelDir !== undefined && !isDirectory(baseDir)) {
      throw new Error(`Offline ONNX model directory not found: ${baseDir}`);
    }
  } else if (options.modelDir !== undefined) {
    baseDir = assertLocalPath(options.modelDir, 'modelDir');
    if (!isDirectory(baseDir)) {
      throw new Error(`Offline ONNX model directory not found: ${baseDir}`);
    }
    const found = MODEL_CANDIDATES.map((rel) => join(baseDir, rel)).find((candidate) => isRegularFile(candidate));
    if (!found) {
      throw new Error(
        `No offline ONNX model file found under ${baseDir} (tried: ${MODEL_CANDIDATES.join(', ')})`,
      );
    }
    modelPath = found;
  } else {
    throw new TypeError('Offline ONNX provider requires either modelDir or modelPath');
  }

  let tokenizerPath: string | undefined;
  if (options.tokenizerPath !== undefined) {
    tokenizerPath = assertLocalPath(options.tokenizerPath, 'tokenizerPath');
    if (!isRegularFile(tokenizerPath)) {
      throw new Error(`Offline tokenizer file not found: ${tokenizerPath}`);
    }
  } else if (!options.hasCustomTokenizer) {
    const candidates = [join(baseDir, 'tokenizer.json')];
    const modelParent = dirname(modelPath);
    if (modelParent !== baseDir) candidates.push(join(modelParent, 'tokenizer.json'));
    if (basename(modelParent).toLowerCase() === 'onnx') {
      candidates.push(join(dirname(modelParent), 'tokenizer.json'));
    }
    const foundTok = candidates.find((candidate) => isRegularFile(candidate));
    if (!foundTok) {
      throw new Error(
        `Offline tokenizer.json not found for ${modelPath} (checked: ${[...new Set(candidates)].join(', ')})`,
      );
    }
    tokenizerPath = foundTok;
  }

  const rawId = options.modelId?.trim() || basename(baseDir) || basename(modelPath, '.onnx');
  const modelId = rawId.replace(/[^a-zA-Z0-9._:/@-]/g, '_').slice(0, 80) || 'local-onnx';

  return {
    modelPath,
    ...(tokenizerPath === undefined ? {} : { tokenizerPath }),
    modelId,
  };
}

/** Deterministic, sub-millisecond content signature using size + head/tail 64 KiB slices. */
export function fastFileSignature(filePath: string): string {
  const fd = openSync(filePath, 'r');
  try {
    const { size } = fstatSync(fd);
    const hash = createHash('sha256').update(String(size)).update('\0');
    if (size <= SAMPLE_BYTES * 2) {
      const buf = Buffer.allocUnsafe(size);
      let offset = 0;
      while (offset < size) {
        const read = readSync(fd, buf, offset, size - offset, offset);
        if (read === 0) break;
        offset += read;
      }
      hash.update(buf.subarray(0, offset));
    } else {
      const head = Buffer.allocUnsafe(SAMPLE_BYTES);
      const tail = Buffer.allocUnsafe(SAMPLE_BYTES);
      const headRead = readSync(fd, head, 0, SAMPLE_BYTES, 0);
      const tailRead = readSync(fd, tail, 0, SAMPLE_BYTES, size - SAMPLE_BYTES);
      hash.update(head.subarray(0, headRead));
      hash.update(tail.subarray(0, tailRead));
    }
    return hash.digest('hex').slice(0, 16);
  } finally {
    closeSync(fd);
  }
}

export function buildDefaultFingerprint(params: {
  readonly explicitFingerprint?: string;
  readonly files: ResolvedOfflineFiles;
  readonly pooling: PoolingStrategy;
  readonly normalize: boolean;
  readonly maxSequenceLength: number;
  readonly dimensions: number;
}): string {
  if (params.explicitFingerprint !== undefined) {
    const trimmed = params.explicitFingerprint.trim();
    if (!trimmed || trimmed.length > 300) {
      throw new RangeError('Custom ONNX fingerprint must be 1..300 non-whitespace characters');
    }
    return trimmed;
  }
  const modelSig = fastFileSignature(params.files.modelPath);
  const tokSig = params.files.tokenizerPath ? fastFileSignature(params.files.tokenizerPath) : 'customtok';
  const raw = `onnx:v1:${params.files.modelId}:${modelSig}:${tokSig}:p=${params.pooling}:n=${params.normalize ? 1 : 0}:m=${params.maxSequenceLength}:d=${params.dimensions}`;
  if (raw.length <= 256) return raw;
  const digest = createHash('sha256').update(raw).digest('hex').slice(0, 24);
  return `onnx:v1:${params.files.modelId.slice(0, 48)}:${digest}:d=${params.dimensions}`;
}
