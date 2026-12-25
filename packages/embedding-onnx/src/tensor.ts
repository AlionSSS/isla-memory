import type {
  InputDtype,
  OnnxRuntimeLike,
  OnnxTensorData,
  OnnxTensorLike,
  PoolingStrategy,
  TokenizedBatch,
} from './types.js';

const PREFERRED_OUTPUT_NAMES = [
  'sentence_embedding',
  'dense_vecs',
  'last_hidden_state',
  'token_embeddings',
  'pooler_output',
] as const;

function toTypedTensorArray(values: readonly number[], dtype: InputDtype): BigInt64Array | Int32Array {
  if (dtype === 'int64') {
    const out = new BigInt64Array(values.length);
    for (let i = 0; i < values.length; i++) out[i] = BigInt(values[i]!);
    return out;
  }
  const out = new Int32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i]!;
  return out;
}

export function createInputFeeds(
  runtime: OnnxRuntimeLike,
  sessionInputNames: readonly string[],
  batch: TokenizedBatch,
  inputDtype: InputDtype,
): Record<string, OnnxTensorLike> {
  if (!sessionInputNames.includes('input_ids')) {
    throw new Error(`ONNX session does not accept "input_ids" (inputs: ${sessionInputNames.join(', ')})`);
  }
  const dims = [batch.batchSize, batch.seqLen];
  const feeds: Record<string, OnnxTensorLike> = {
    input_ids: new runtime.Tensor(inputDtype, toTypedTensorArray(batch.inputIds, inputDtype), dims),
  };
  if (sessionInputNames.includes('attention_mask')) {
    feeds.attention_mask = new runtime.Tensor(inputDtype, toTypedTensorArray(batch.attentionMask, inputDtype), dims);
  }
  if (sessionInputNames.includes('token_type_ids')) {
    feeds.token_type_ids = new runtime.Tensor(inputDtype, toTypedTensorArray(batch.tokenTypeIds, inputDtype), dims);
  }
  return feeds;
}

/** Decode IEEE-754 binary16 (FP16) stored in a Uint16Array. */
export function float16ToFloat32(bits: number): number {
  const sign = (bits & 0x8000) !== 0 ? -1 : 1;
  const exponent = (bits & 0x7c00) >>> 10;
  const fraction = bits & 0x03ff;
  if (exponent === 0) {
    return fraction === 0 ? sign * 0 : sign * Math.pow(2, -14) * (fraction / 1024);
  }
  if (exponent === 0x1f) {
    return fraction === 0 ? sign * Infinity : NaN;
  }
  return sign * Math.pow(2, exponent - 15) * (1 + fraction / 1024);
}

function resolveOutputTensor(
  outputs: Readonly<Record<string, OnnxTensorLike>>,
  sessionOutputNames: readonly string[],
  explicitOutputName?: string,
): OnnxTensorLike {
  if (explicitOutputName !== undefined) {
    const target = outputs[explicitOutputName];
    if (!target) {
      throw new Error(`ONNX output "${explicitOutputName}" missing from session result`);
    }
    return target;
  }
  for (const name of PREFERRED_OUTPUT_NAMES) {
    if (outputs[name]) return outputs[name]!;
  }
  const firstSessionName = sessionOutputNames[0];
  if (firstSessionName && outputs[firstSessionName]) return outputs[firstSessionName]!;
  const firstKey = Object.keys(outputs)[0];
  if (firstKey && outputs[firstKey]) return outputs[firstKey]!;
  throw new Error('ONNX session returned no output tensors');
}

function readTensorElement(data: OnnxTensorData, isFloat16: boolean, index: number): number {
  const raw = data[index] as unknown;
  const numeric = typeof raw === 'bigint' ? Number(raw) : Number(raw);
  const value = isFloat16 ? float16ToFloat32(numeric) : numeric;
  if (!Number.isFinite(value)) {
    throw new Error('ONNX embedding output contains non-finite value');
  }
  return value;
}

function l2Normalize(vector: Float32Array): Float32Array {
  let scale = 0;
  for (let i = 0; i < vector.length; i++) {
    const abs = Math.abs(vector[i]!);
    if (abs > scale) scale = abs;
  }
  if (scale === 0) throw new Error('ONNX embedding norm is zero');
  let sumSq = 0;
  for (let i = 0; i < vector.length; i++) {
    const scaled = vector[i]! / scale;
    sumSq += scaled * scaled;
  }
  const norm = scale * Math.sqrt(sumSq);
  if (!Number.isFinite(norm) || norm === 0) throw new Error('Invalid ONNX embedding norm');
  for (let i = 0; i < vector.length; i++) {
    vector[i] = vector[i]! / norm;
  }
  return vector;
}

export function extractEmbeddings(
  outputs: Readonly<Record<string, OnnxTensorLike>>,
  sessionOutputNames: readonly string[],
  batch: TokenizedBatch,
  options: {
    readonly dimensions: number;
    readonly pooling: PoolingStrategy;
    readonly normalize: boolean;
    readonly outputName?: string;
  },
): Float32Array[] {
  const tensor = resolveOutputTensor(outputs, sessionOutputNames, options.outputName);
  const dims = tensor.dims;
  const isFloat16 = tensor.type === 'float16' || tensor.data instanceof Uint16Array;

  if (dims.length === 2) {
    const [rows, hidden] = dims;
    if (rows !== batch.batchSize || hidden === undefined || hidden < options.dimensions) {
      throw new Error(
        `Incompatible 2D ONNX output shape [${dims.join(', ')}] for batchSize=${batch.batchSize}, dimensions=${options.dimensions}`,
      );
    }
    const result: Float32Array[] = [];
    for (let r = 0; r < batch.batchSize; r++) {
      const vec = new Float32Array(options.dimensions);
      const base = r * hidden;
      for (let d = 0; d < options.dimensions; d++) {
        vec[d] = readTensorElement(tensor.data, isFloat16, base + d);
      }
      result.push(options.normalize ? l2Normalize(vec) : vec);
    }
    return result;
  }

  if (dims.length === 3) {
    const [rows, seqLen, hidden] = dims;
    if (rows !== batch.batchSize || seqLen !== batch.seqLen || hidden === undefined || hidden < options.dimensions) {
      throw new Error(
        `Incompatible 3D ONNX output shape [${dims.join(', ')}] for batch=[${batch.batchSize}, ${batch.seqLen}], dimensions=${options.dimensions}`,
      );
    }
    const result: Float32Array[] = [];
    for (let r = 0; r < batch.batchSize; r++) {
      const vec = new Float32Array(options.dimensions);
      if (options.pooling === 'cls') {
        const base = r * seqLen * hidden;
        for (let d = 0; d < options.dimensions; d++) {
          vec[d] = readTensorElement(tensor.data, isFloat16, base + d);
        }
      } else {
        let tokenCount = 0;
        const maskOffset = r * seqLen;
        for (let t = 0; t < seqLen; t++) {
          const weight = batch.attentionMask[maskOffset + t]!;
          if (weight <= 0) continue;
          tokenCount += weight;
          const base = (r * seqLen + t) * hidden;
          for (let d = 0; d < options.dimensions; d++) {
            vec[d] = vec[d]! + readTensorElement(tensor.data, isFloat16, base + d) * weight;
          }
        }
        if (tokenCount === 0) throw new Error('ONNX mean pooling encountered all-zero attention mask');
        for (let d = 0; d < options.dimensions; d++) {
          vec[d] = vec[d]! / tokenCount;
        }
      }
      result.push(options.normalize ? l2Normalize(vec) : vec);
    }
    return result;
  }

  throw new Error(`Unsupported ONNX output rank ${dims.length} (expected 2D or 3D tensor)`);
}
