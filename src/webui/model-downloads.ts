import { join } from 'node:path';
import { embeddingModel, fetchEmbeddingModel } from '../llm/model-fetch.js';
import type { FetchEmbeddingModelOptions, FetchEmbeddingModelResult } from '../llm/model-fetch.js';

export type EmbeddingModelDownloadStatus = 'downloading' | 'done' | 'error';

export interface EmbeddingModelDownloadState {
  readonly id: string;
  readonly status: EmbeddingModelDownloadStatus;
  readonly file: string | null;
  readonly received: number;
  readonly total: number;
  readonly error?: string;
  readonly startedAt: number;
  readonly finishedAt?: number;
}

export type EmbeddingModelFetcher = (
  id: string,
  options?: FetchEmbeddingModelOptions,
) => Promise<FetchEmbeddingModelResult>;

export interface ModelDownloadManager {
  start(id: string): EmbeddingModelDownloadState;
  status(id: string): EmbeddingModelDownloadState | null;
}

interface MutableDownloadState {
  id: string;
  status: EmbeddingModelDownloadStatus;
  file: string | null;
  received: number;
  total: number;
  error?: string;
  startedAt: number;
  finishedAt?: number;
}

function snapshot(state: MutableDownloadState): EmbeddingModelDownloadState {
  return { ...state };
}

/**
 * Explicit ONNX model downloads triggered by an authenticated WebUI request.
 * The Core engine never downloads implicitly; this manager only runs on user action.
 */
export function createModelDownloadManager(deps: {
  readonly fetchModel?: EmbeddingModelFetcher;
  readonly resolveManifest?: typeof embeddingModel;
  readonly modelRoot?: string;
} = {}): ModelDownloadManager {
  const fetchModel = deps.fetchModel ?? fetchEmbeddingModel;
  const resolveManifest = deps.resolveManifest ?? embeddingModel;
  const modelRoot = deps.modelRoot;
  const states = new Map<string, MutableDownloadState>();

  return {
    status(id) {
      const state = states.get(id);
      return state ? snapshot(state) : null;
    },

    start(id) {
      const manifest = resolveManifest(id);
      const existing = states.get(id);
      if (existing?.status === 'downloading') return snapshot(existing);

      const total = manifest.files.reduce((sum, file) => sum + file.bytes, 0);
      const expectedByFile = new Map(manifest.files.map((file) => [file.path, file.bytes]));
      const progressByFile = new Map<string, number>();
      const state: MutableDownloadState = {
        id,
        status: 'downloading',
        file: null,
        received: 0,
        total,
        startedAt: Date.now(),
      };
      states.set(id, state);

      void Promise.resolve()
        .then(() => fetchModel(id, {
          ...(modelRoot === undefined ? {} : { dir: join(modelRoot, manifest.id) }),
          onProgress: ({ file, received }) => {
            if (state.status !== 'downloading') return;
            const expected = expectedByFile.get(file) ?? received;
            progressByFile.set(file, Math.min(received, expected));
            state.file = file;
            let sum = 0;
            for (const value of progressByFile.values()) sum += value;
            state.received = Math.min(total, sum);
          },
        }))
        .then(() => {
          if (state.status !== 'downloading') return;
          state.status = 'done';
          state.file = null;
          state.received = total;
          state.finishedAt = Date.now();
        })
        .catch((error: unknown) => {
          state.status = 'error';
          state.error = error instanceof Error ? error.message : String(error);
          state.finishedAt = Date.now();
        });

      return snapshot(state);
    },
  };
}
