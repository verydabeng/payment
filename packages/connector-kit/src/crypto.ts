import type { SecretValue } from '@payment/core';

/** Web Crypto helpers (Workers and Node). Signatures are compared in constant time. */
const encoder = new TextEncoder();

async function hmac(key: string, message: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey(
    'raw',
    encoder.encode(key),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  return new Uint8Array(await crypto.subtle.sign('HMAC', k, encoder.encode(message)));
}

export async function hmacSha256Hex(key: string, message: string): Promise<string> {
  return [...(await hmac(key, message))].map((b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256Base64(key: string, message: string): Promise<string> {
  return btoa(String.fromCharCode(...(await hmac(key, message))));
}

export function timingSafeEqual(a: string, b: string): boolean {
  const x = encoder.encode(a);
  const y = encoder.encode(b);
  let diff = x.length ^ y.length;
  for (let i = 0; i < Math.max(x.length, y.length); i++) diff |= (x[i] ?? 0) ^ (y[i] ?? 0);
  return diff === 0;
}

/**
 * Webhook signature check during secret rotation: sign with EVERY active secret in parallel and test
 * all of them (no early exit, so timing doesn't reveal which secret matched).
 */
export async function anySecretMatches(
  secrets: readonly SecretValue[],
  sign: (secret: string) => Promise<string>,
  matches: (expected: string) => boolean,
): Promise<boolean> {
  const expected = await Promise.all(secrets.map((s) => sign(s.reveal())));
  return expected.map(matches).reduce((any, m) => any || m, false);
}
