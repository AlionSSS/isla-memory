declare global {
  interface Window {
    __ISLA_BASE_PATH__?: string;
  }
}

export function getBasePath(): string {
  return window.__ISLA_BASE_PATH__ ?? '';
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfterMs?: number,
  ) {
    super(message);
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    (err instanceof DOMException && err.name === 'AbortError') ||
    (err instanceof Error && err.name === 'AbortError')
  );
}

export function getErrorMessage(err: unknown, fallback = '请求失败'): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === 'string' && err) return err;
  return fallback;
}

const unauthorizedListeners = new Set<() => void>();

export function subscribeUnauthorized(listener: () => void): () => void {
  unauthorizedListeners.add(listener);
  return () => {
    unauthorizedListeners.delete(listener);
  };
}

export async function apiFetch<T>(path: string, init: RequestInit = {}): Promise<T> {
  const url = `${getBasePath()}/admin/api${path}`;
  const headers = new Headers(init.headers);
  if (init.body && !headers.has('Content-Type')) {
    headers.set('Content-Type', 'application/json');
  }
  const res = await fetch(url, { ...init, headers, credentials: 'same-origin' });
  const text = await res.text();
  let data: Record<string, unknown> = {};
  if (text) {
    try {
      data = JSON.parse(text) as Record<string, unknown>;
    } catch {
      data = { message: text };
    }
  }
  if (!res.ok) {
    if (res.status === 401 && path !== '/auth/login' && path !== '/auth/setup') {
      for (const listener of unauthorizedListeners) listener();
    }
    throw new ApiError(
      res.status,
      String(data.error ?? 'error'),
      String(data.message ?? res.statusText),
      typeof data.retryAfterMs === 'number' ? data.retryAfterMs : undefined,
    );
  }
  return data as T;
}

export function botApiPath(bot: { botId: string }, suffix: string): string {
  return `/bots/${encodeURIComponent(bot.botId)}${suffix}`;
}
