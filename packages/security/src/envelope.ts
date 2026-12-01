import { err, ok, SecretValue, type Result } from '@payment/core';
import { fromBase64, fromUtf8, randomBytes, toBase64, utf8 } from './bytes.ts';
import type { KeyManagementService, KmsError, WrappedKey } from './kms.ts';

/** What gets stored: safe to put in a database; useless without the KMS. */
export interface SealedSecret {
  readonly v: 1;
  readonly dek: WrappedKey;
  readonly iv: string;
  readonly ciphertext: string;
}

export type EnvelopeError = KmsError | { readonly kind: 'decrypt_failed' };

/**
 * AAD binds the ciphertext to its row (`tenantId|purpose|recordId`, ADR 0003), so a sealed value
 * copied to another row or tenant fails to open.
 */
export async function seal(
  kms: KeyManagementService,
  plaintext: SecretValue,
  aad: string,
): Promise<SealedSecret> {
  const dekBytes = randomBytes(32);
  const dek = await crypto.subtle.importKey('raw', dekBytes, 'AES-GCM', false, ['encrypt']);
  const iv = randomBytes(12);
  const ct = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: utf8(aad) },
    dek,
    utf8(plaintext.reveal()),
  );
  return { v: 1, dek: await kms.wrap(dekBytes), iv: toBase64(iv), ciphertext: toBase64(new Uint8Array(ct)) };
}

export async function open(
  kms: KeyManagementService,
  sealed: SealedSecret,
  aad: string,
): Promise<Result<SecretValue, EnvelopeError>> {
  const dekBytes = await kms.unwrap(sealed.dek);
  if (!dekBytes.ok) return dekBytes;
  const iv = fromBase64(sealed.iv);
  const ct = fromBase64(sealed.ciphertext);
  if (iv === null || ct === null) return err({ kind: 'decrypt_failed' });
  try {
    const dek = await crypto.subtle.importKey('raw', dekBytes.value, 'AES-GCM', false, ['decrypt']);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv, additionalData: utf8(aad) }, dek, ct);
    return ok(new SecretValue(fromUtf8(new Uint8Array(pt))));
  } catch {
    return err({ kind: 'decrypt_failed' });
  }
}

/** KEK rotation: re-wrap only the DEK under the active KEK. The payload ciphertext is untouched. */
export async function rewrap(
  kms: KeyManagementService,
  sealed: SealedSecret,
): Promise<Result<SealedSecret, KmsError>> {
  if (sealed.dek.kekId === kms.activeKekId) return ok(sealed);
  const dek = await kms.unwrap(sealed.dek);
  if (!dek.ok) return dek;
  return ok({ ...sealed, dek: await kms.wrap(dek.value) });
}
