declare module 'usearch' {
  export const MetricKind: {
    readonly Cos: unknown;
    readonly IP: unknown;
    readonly L2sq: unknown;
  };

  export const ScalarKind: {
    readonly F32: unknown;
    readonly F16: unknown;
    readonly I8: unknown;
  };

  export interface IndexOptions {
    readonly dimensions: number;
    readonly metric: unknown;
    readonly quantization: unknown;
    readonly connectivity?: number;
    readonly expansion_add?: number;
    readonly expansion_search?: number;
    readonly multi?: boolean;
  }

  export interface SearchMatches {
    readonly keys: BigUint64Array;
    readonly distances: Float32Array;
  }

  export class Index {
    constructor(options: IndexOptions);
    size(): number;
    contains(key: bigint): boolean;
    count(key: bigint): number;
    add(keys: bigint | BigUint64Array, vectors: Int8Array | Float32Array, threads?: number): void;
    remove(keys: bigint | BigUint64Array): number;
    search(query: Int8Array | Float32Array, count: number, threads?: number): SearchMatches;
    save(path: string): void;
    load(path: string): void;
  }

  export function exactSearch(
    dataset: Int8Array | Float32Array,
    queries: Int8Array | Float32Array,
    dimensions: number,
    count: number,
    metric: unknown,
    threads?: number,
  ): SearchMatches;
}
