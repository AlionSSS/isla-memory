import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { oneBotSegments } from '../protocol/onebot.js';
import type { ExtractorMediaType, OneBotV11Event } from '../types.js';

/**
 * Local image copies kept for extraction. A raw episode stores text only, so an enabled
 * `extractionImages` switch downloads the picture once, while the URL still works, and keeps the
 * bytes next to the episode they belong to.
 */
export interface CapturedImage {
  readonly mediaType: ExtractorMediaType;
  readonly sha256: string;
  readonly data: Uint8Array;
}

export interface CaptureLimits {
  /** Images taken from one message; the remainder keep only their `[image]` marker. */
  readonly maxImages: number;
  readonly maxBytes: number;
  /** Wall-clock budget for the whole message, shared by every image. */
  readonly timeoutMs: number;
}

const maxRedirects = 3;

/** Sources a OneBot image segment may carry that we are willing to fetch. */
export function collectImageSources(message: OneBotV11Event['message']): string[] {
  const segments = oneBotSegments(message);
  if (!Array.isArray(segments)) return [];
  const sources: string[] = [];
  for (const segment of segments) {
    if (segment.type !== 'image' || typeof segment.data !== 'object' || segment.data === null) continue;
    const candidate = segment.data.url ?? segment.data.file;
    // A local path or a bare `base64://` payload has no trustworthy media type; skip it.
    if (typeof candidate === 'string' && /^(?:https?:|data:)/i.test(candidate)) sources.push(candidate);
  }
  return sources;
}

function isPublicAddress(address: string): boolean {
  if (isIP(address) === 4) {
    const value = address.split('.').reduce((result, octet) => result * 256 + Number(octet), 0);
    const inRange = (base: number, bits: number): boolean => {
      const size = 2 ** (32 - bits);
      return value >= base && value < base + size;
    };
    return ![
      [0x00000000, 8], [0x0a000000, 8], [0x64400000, 10], [0x7f000000, 8], [0xa9fe0000, 16],
      [0xac100000, 12], [0xc0000000, 24], [0xc0000200, 24], [0xc0586300, 24], [0xc0a80000, 16],
      [0xc6120000, 15], [0xc6336400, 24], [0xcb007100, 24], [0xe0000000, 4],
    ].some(([base, bits]) => inRange(base!, bits!));
  }
  const normalized = address.toLowerCase();
  if (normalized === '::' || normalized === '::1') return false;
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(normalized);
  if (mapped !== null) return isPublicAddress(mapped[1]!);
  const first = Number.parseInt(normalized.split(':', 1)[0] || '0', 16);
  return (first & 0xfe00) !== 0xfc00 && (first & 0xffc0) !== 0xfe80 && (first & 0xffc0) !== 0xfec0 &&
    (first & 0xff00) !== 0xff00 && !normalized.startsWith('2001:db8:');
}

/** Reject anything that would reach this machine or its private network. */
async function requirePublicUrl(source: string | URL): Promise<URL> {
  const url = source instanceof URL ? source : new URL(source);
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new TypeError('image URL must use http or https');
  }
  if (url.username !== '' || url.password !== '') throw new TypeError('image URL must not carry credentials');
  if (isIP(url.hostname) !== 0) {
    if (!isPublicAddress(url.hostname)) throw new TypeError('image URL must use a public address');
    return url;
  }
  const addresses = await lookup(url.hostname, { all: true, verbatim: true });
  if (addresses.length === 0 || addresses.some(({ address }) => !isPublicAddress(address))) {
    throw new TypeError('image URL resolves to a non-public address');
  }
  return url;
}

function ascii(data: Uint8Array, from: number, to: number): string {
  return String.fromCharCode(...data.subarray(from, to));
}

/** Trust the bytes, not the declared type: a provider may label anything as an image. */
function sniffMediaType(data: Uint8Array): ExtractorMediaType | undefined {
  if (data.length >= 8 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) {
    return 'image/png';
  }
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  if (data.length >= 12 && ascii(data, 0, 4) === 'RIFF' && ascii(data, 8, 12) === 'WEBP') return 'image/webp';
  if (data.length >= 6 && ascii(data, 0, 3) === 'GIF') return 'image/gif';
  return undefined;
}

function captured(data: Uint8Array): CapturedImage | undefined {
  const mediaType = sniffMediaType(data);
  if (mediaType === undefined || data.byteLength === 0) return undefined;
  return { mediaType, sha256: createHash('sha256').update(data).digest('hex'), data };
}

function dataImage(source: string, maxBytes: number): CapturedImage | undefined {
  const match = /^data:[^;,]*;base64,(.*)$/is.exec(source);
  if (match === null) return undefined;
  const compact = match[1]!.replace(/\s/g, '');
  if (compact.length > Math.ceil(maxBytes / 3) * 4 + 4) return undefined;
  const data = Buffer.from(compact, 'base64');
  return data.byteLength > maxBytes ? undefined : captured(data);
}

async function httpImage(source: string, maxBytes: number, signal: AbortSignal): Promise<CapturedImage | undefined> {
  let url = await requirePublicUrl(source);
  for (let redirects = 0; redirects <= maxRedirects; redirects++) {
    const response = await fetch(url, { redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel();
      if (location === null) return undefined;
      url = await requirePublicUrl(new URL(location, url));
      continue;
    }
    if (!response.ok) {
      await response.body?.cancel();
      return undefined;
    }
    const declared = Number(response.headers.get('content-length'));
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      return undefined;
    }
    if (response.body === null) return undefined;
    const chunks: Uint8Array[] = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > maxBytes) {
        await response.body.cancel();
        return undefined;
      }
      chunks.push(chunk);
    }
    const data = new Uint8Array(length);
    let offset = 0;
    for (const chunk of chunks) {
      data.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return captured(data);
  }
  return undefined;
}

/**
 * One failed, oversized or non-public image never blocks the message: the episode is still stored,
 * it just keeps the `[image]` marker its rendered text already has.
 */
export async function captureImages(sources: readonly string[], limits: CaptureLimits): Promise<CapturedImage[]> {
  if (sources.length === 0) return [];
  const signal = AbortSignal.timeout(limits.timeoutMs);
  const images: CapturedImage[] = [];
  for (const source of sources.slice(0, limits.maxImages)) {
    try {
      const image = source.startsWith('data:')
        ? dataImage(source, limits.maxBytes)
        : await httpImage(source, limits.maxBytes, signal);
      if (image !== undefined) images.push(image);
    } catch {
      // Missing bytes only cost the image, never the episode.
    }
    if (signal.aborted) break;
  }
  return images;
}
