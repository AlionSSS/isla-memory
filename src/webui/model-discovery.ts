import { statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import type { OnnxEmbeddingModelOption } from './admin-contract.js';
import { loadCoreConfigFile, saveCoreConfigFile } from '../config/config-file.js';
import { defaultModelDir, embeddingModels } from '../llm/model-fetch.js';

export const DEFAULT_LOCAL_ONNX_MODEL_ID = 'bge-small-zh-v1.5';

export function isOnnxEmbeddingPackageAvailable(): boolean {
  try {
    const req = createRequire(import.meta.url);
    req.resolve('@isla-memory/embedding-onnx');
    req.resolve('onnxruntime-node');
    return true;
  } catch {
    return false;
  }
}

export function isExtractorConfigured(config: unknown): boolean {
  if (!config || typeof config !== 'object' || Array.isArray(config)) return false;
  const extractor = (config as Record<string, unknown>).extractorLlm;
  if (!extractor || typeof extractor !== 'object' || Array.isArray(extractor)) return false;
  const mode = (extractor as Record<string, unknown>).mode;
  return typeof mode === 'string' && mode.trim() !== '' && mode !== 'disabled';
}

export function listOnnxEmbeddingModels(modelRoot: string): OnnxEmbeddingModelOption[] {
  return embeddingModels.map((model) => {
    const modelDir = defaultModelDir(model.id, modelRoot);
    const downloaded = model.files.every((file) => {
      try {
        const stat = statSync(join(modelDir, ...file.path.split('/')));
        return stat.isFile() && stat.size === file.bytes;
      } catch {
        return false;
      }
    });
    return {
      id: model.id,
      label: model.label,
      dimensions: model.dimensions,
      pooling: model.pooling,
      modelDir,
      downloaded,
    };
  });
}

/**
 * Enables the bundled local ONNX embedding model on first launch of the standalone server
 * when `embedding` has not been explicitly configured yet. Never overwrites explicit user
 * choices (including `disabled` or `cloud`) and leaves SDK defaults untouched.
 */
export function seedDefaultOnnxEmbedding(
  dataDir: string,
  options: {
    readonly modelsDir?: string;
    readonly modelId?: string;
    readonly isPackageAvailable?: () => boolean;
  } = {},
): { readonly modelId: string; readonly modelDir: string; readonly dimensions: 512 | 1024 } | null {
  const existing = loadCoreConfigFile(dataDir);
  if (existing.embedding !== undefined) return null;
  const checkAvailable = options.isPackageAvailable ?? isOnnxEmbeddingPackageAvailable;
  if (!checkAvailable()) return null;
  const modelsDir = options.modelsDir ?? join(dataDir, 'models');
  const targetId = options.modelId ?? DEFAULT_LOCAL_ONNX_MODEL_ID;
  const model = listOnnxEmbeddingModels(modelsDir).find((item) => item.id === targetId && item.downloaded);
  if (!model || (model.dimensions !== 512 && model.dimensions !== 1024)) return null;
  // Store a dataDir-relative path when the model lives under `<dataDir>/models/` so moving or copying
  // the portable directory continues to resolve locally without changing the vector fingerprint.
  const configuredModelDir = options.modelsDir === undefined ? `models/${model.id}` : model.modelDir;
  saveCoreConfigFile(dataDir, {
    ...existing,
    embedding: {
      mode: 'onnx',
      modelDir: configuredModelDir,
      dimensions: model.dimensions,
      pooling: model.pooling,
    },
  });
  return { modelId: model.id, modelDir: configuredModelDir, dimensions: model.dimensions };
}
