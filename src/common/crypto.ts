import { createHash, timingSafeEqual } from 'node:crypto';

export function safeStringEqual(expected: string, candidate: string): boolean {
  const a = createHash('sha256').update(expected, 'utf8').digest();
  const b = createHash('sha256').update(candidate, 'utf8').digest();
  return timingSafeEqual(a, b);
}
