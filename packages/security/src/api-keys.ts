import {
  err,
  instant,
  memoizeByObject,
  ok,
  SecretValue,
  type Instant,
  type Result,
  type TenantId,
} from '@payment/core';
import { constantTimeEqual, randomBase62, utf8 } from './bytes.ts';

export type ApiKeyStatus = 'active' | 'expiring' | 'revoked';

/** Stored form: the plaintext secret is shown once at creation and never stored (ADR 0003 §2). */
export interface ApiKeyRecord {
  readonly keyId: string;
  readonly tenantId: TenantId;
  readonly env: 'test' | 'live';
  readonly hash: string;
  readonly scopes: readonly string[];
  readonly status: ApiKeyStatus;
  /** Set when expiring (rotation grace period) or for keys issued with a lifetime. */
  readonly expiresAt: Instant | null;
}

export type ApiKeyError =
  | { readonly kind: 'malformed' }
  | { readonly kind: 'unknown_key' }
  | { readonly kind: 'bad_secret' }
  | { readonly kind: 'revoked' }
  | { readonly kind: 'expired' };

const FORMAT = /^pk_(test|live)_([0-9A-Za-z]{16})_([0-9A-Za-z]{43})$/;

/** Imported once per pepper per isolate: key import is the costliest step of verifying a request. */
const hmacKey = memoizeByObject((pepper: SecretValue): Promise<CryptoKey> =>
  crypto.subtle.importKey('raw', utf8(pepper.reveal()), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']),
);

async function hmacHex(pepper: SecretValue, secret: string): Promise<string> {
  const key = await hmacKey(pepper);
  return [...new Uint8Array(await crypto.subtle.sign('HMAC', key, utf8(secret)))]
    .map((b) => b.toString(16).padStart(2, '0'))
    .join('');
}

export async function issueApiKey(
  pepper: SecretValue,
  tenantId: TenantId,
  env: 'test' | 'live',
  scopes: readonly string[],
): Promise<{ plaintext: SecretValue; record: ApiKeyRecord }> {
  const keyId = randomBase62(16);
  const secret = randomBase62(43); // ~256 bits
  return {
    plaintext: new SecretValue(`pk_${env}_${keyId}_${secret}`),
    record: {
      keyId,
      tenantId,
      env,
      hash: await hmacHex(pepper, secret),
      scopes,
      status: 'active',
      expiresAt: null,
    },
  };
}

export function parseApiKey(presented: string): { keyId: string; secret: string } | null {
  const m = FORMAT.exec(presented);
  return m?.[2] !== undefined && m[3] !== undefined ? { keyId: m[2], secret: m[3] } : null;
}

/** Look up by public keyId, compare HMAC in constant time, then check lifecycle. */
export async function verifyApiKey(
  pepper: SecretValue,
  presented: string,
  lookup: (keyId: string) => Promise<ApiKeyRecord | null>,
  now: Instant,
): Promise<Result<ApiKeyRecord, ApiKeyError>> {
  const parsed = parseApiKey(presented);
  if (parsed === null) return err({ kind: 'malformed' });
  const record = await lookup(parsed.keyId);
  if (record === null) return err({ kind: 'unknown_key' });
  if (!constantTimeEqual(utf8(await hmacHex(pepper, parsed.secret)), utf8(record.hash)))
    return err({ kind: 'bad_secret' });
  if (record.status === 'revoked') return err({ kind: 'revoked' });
  if (record.expiresAt !== null && now >= record.expiresAt) return err({ kind: 'expired' });
  return ok(record);
}

/** Rotation: the old key keeps working until the grace period ends; the new one is active now. */
export function startRotation(
  old: ApiKeyRecord,
  now: Instant,
  graceMs: number,
): Result<ApiKeyRecord, 'invalid_grace'> {
  const end = instant(Math.min(old.expiresAt ?? Infinity, now + graceMs));
  return end.ok && graceMs >= 0
    ? ok({ ...old, status: 'expiring', expiresAt: end.value })
    : err('invalid_grace');
}

export const revoke = (k: ApiKeyRecord): ApiKeyRecord => ({ ...k, status: 'revoked' });
