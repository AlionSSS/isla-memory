const TOKEN_BYTE_LENGTH = 32;

/**
 * Generates a high-entropy URL/header-safe bearer token (base64url, no padding).
 * Uses Web Crypto so it works in browsers and Node 22+.
 */
export function generateAccessToken(byteLength = TOKEN_BYTE_LENGTH): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/u, '');
}
