import type { IncomingMessage, ServerResponse } from 'node:http';
import { safeStringEqual } from '../common/crypto.js';

export { safeStringEqual };

const MAX_BODY_BYTES = 1024 * 1024;

export class HttpError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: Record<string, unknown>,
  ) {
    super(message);
  }
}

export function normalizeBasePath(raw: string | undefined): string {
  if (!raw || raw.trim() === '' || raw.trim() === '/') return '';
  let clean = raw.trim();
  if (!clean.startsWith('/')) clean = `/${clean}`;
  return clean.replace(/\/+$/, '');
}

export function parseCookies(header: string | undefined): Record<string, string> {
  if (!header) return {};
  const out: Record<string, string> = {};
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const value = part.slice(idx + 1).trim();
    if (key) out[key] = decodeURIComponent(value);
  }
  return out;
}

export function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  headers: Record<string, string> = {},
): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    ...headers,
  });
  res.end(body);
}

export async function readJsonBody<T extends Record<string, unknown>>(req: IncomingMessage): Promise<T> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > MAX_BODY_BYTES) throw new HttpError(413, 'payload_too_large', 'Request body too large');
    chunks.push(buf);
  }
  if (chunks.length === 0) return {} as T;
  const text = Buffer.concat(chunks).toString('utf8').trim();
  if (!text) return {} as T;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be valid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new HttpError(400, 'invalid_body', 'Request body must be a JSON object');
  }
  return parsed as T;
}

export function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const forwarded = req.headers['x-forwarded-for'];
    if (typeof forwarded === 'string' && forwarded.trim()) {
      return forwarded.split(',')[0]!.trim();
    }
  }
  return req.socket.remoteAddress ?? 'unknown';
}

export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) return false;
  if (remoteAddress === '::1' || remoteAddress === '127.0.0.1' || remoteAddress === '::ffff:127.0.0.1') {
    return true;
  }
  return /^(?:127|::ffff:127)\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(remoteAddress);
}

export function isHttpsRequest(req: IncomingMessage, trustProxy: boolean): boolean {
  if (trustProxy && req.headers['x-forwarded-proto'] === 'https') return true;
  return Boolean((req.socket as { encrypted?: boolean }).encrypted);
}

export function assertSameOrigin(req: IncomingMessage, trustProxy: boolean): void {
  const origin = req.headers.origin;
  if (!origin) return;
  let parsedOrigin: URL;
  try {
    parsedOrigin = new URL(origin);
  } catch {
    throw new HttpError(403, 'forbidden_origin', 'Invalid Origin header');
  }
  const host = (trustProxy ? req.headers['x-forwarded-host'] : undefined) ?? req.headers.host;
  const expectedHost = Array.isArray(host) ? host[0] : host;
  if (!expectedHost || parsedOrigin.host !== expectedHost) {
    throw new HttpError(403, 'forbidden_origin', 'Cross-origin mutation rejected');
  }
}

export function queryInt(url: URL, key: string): number | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === '') return undefined;
  const val = Number(raw);
  if (!Number.isSafeInteger(val)) throw new TypeError(`Invalid integer query param: ${key}`);
  return val;
}

export function queryBool(url: URL, key: string): boolean | undefined {
  const raw = url.searchParams.get(key);
  if (raw === null || raw === '') return undefined;
  if (raw === 'true' || raw === '1') return true;
  if (raw === 'false' || raw === '0') return false;
  throw new TypeError(`Invalid boolean query param: ${key}`);
}
