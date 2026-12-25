import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { getErrorMessage, isAbortError } from '../api.ts';

export interface UseApiQueryOptions<T> {
  enabled?: boolean;
  initialData?: T;
  /** 切换 key 时是否暂时保留上一次的数据，默认 true；切 bot 等场景建议设为 false */
  keepPreviousData?: boolean;
  onError?: (err: unknown) => void;
}

export interface UseApiQueryResult<T> {
  data: T | undefined;
  error: string | null;
  loading: boolean;
  isInitialLoading: boolean;
  reload: () => Promise<T | undefined>;
  reloadIfIdle: () => Promise<T | undefined>;
  setData: Dispatch<SetStateAction<T | undefined>>;
}

/**
 * 统一的只读接口查询 Hook：自带 AbortController 取消、请求序号防竞态、错误状态与刷新去重。
 */
export function useApiQuery<T>(
  key: string | null,
  fetcher: (signal: AbortSignal) => Promise<T>,
  options: UseApiQueryOptions<T> = {},
): UseApiQueryResult<T> {
  const { enabled = true, initialData, keepPreviousData = true, onError } = options;
  const active = enabled && key !== null;

  const [data, setData] = useState<T | undefined>(initialData);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState<boolean>(active);

  const fetcherRef = useRef(fetcher);
  fetcherRef.current = fetcher;

  const onErrorRef = useRef(onError);
  onErrorRef.current = onError;

  const seqRef = useRef(0);
  const controllerRef = useRef<AbortController | null>(null);
  const inFlightRef = useRef(false);
  const lastKeyRef = useRef<string | null>(active ? key : null);

  const execute = useCallback(async (targetKey: string): Promise<T | undefined> => {
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;

    const seq = ++seqRef.current;
    inFlightRef.current = true;
    setLoading(true);
    setError(null);

    try {
      const res = await fetcherRef.current(controller.signal);
      if (seq !== seqRef.current || controller.signal.aborted) {
        return undefined;
      }
      setData(res);
      return res;
    } catch (err) {
      if (seq !== seqRef.current || controller.signal.aborted || isAbortError(err)) {
        return undefined;
      }
      setError(getErrorMessage(err));
      onErrorRef.current?.(err);
      return undefined;
    } finally {
      if (seq === seqRef.current) {
        inFlightRef.current = false;
        setLoading(false);
        if (controllerRef.current === controller) {
          controllerRef.current = null;
        }
      }
    }
  }, []);

  useEffect(() => {
    if (!active || key === null) {
      controllerRef.current?.abort();
      controllerRef.current = null;
      seqRef.current += 1;
      inFlightRef.current = false;
      setLoading(false);
      setError(null);
      if (!keepPreviousData) {
        setData(initialData);
      }
      lastKeyRef.current = null;
      return;
    }

    if (!keepPreviousData && lastKeyRef.current !== key) {
      setData(initialData);
    }
    lastKeyRef.current = key;

    void execute(key);

    return () => {
      controllerRef.current?.abort();
      controllerRef.current = null;
      seqRef.current += 1;
      inFlightRef.current = false;
    };
  }, [active, key, keepPreviousData, initialData, execute]);

  const reload = useCallback(async (): Promise<T | undefined> => {
    if (!active || key === null) return undefined;
    return execute(key);
  }, [active, key, execute]);

  const reloadIfIdle = useCallback(async (): Promise<T | undefined> => {
    if (!active || key === null || inFlightRef.current) return undefined;
    return execute(key);
  }, [active, key, execute]);

  return {
    data,
    error,
    loading,
    isInitialLoading: loading && data === undefined,
    reload,
    reloadIfIdle,
    setData,
  };
}
