import { err, ok, type Result } from '@payment/core';
import { fromBase64 } from './bytes.ts';

export interface WrappedKey {
  readonly kekId: string;
  /** base64(iv || ciphertext) of the DEK under the KEK. */
  readonly wrapped: string;
}

export type KmsError =
  | { readonly kind: 'unknown_kek'; readonly kekId: string }
  | { readonly kind: 'unwrap_failed' }
  | { readonly kind: 'invalid_config'; readonly reason: string };

/** Port: production adopters plug in AWS KMS / GCP KMS / Vault (ADR 0003). */
export interface KeyManagementService {
  readonly activeKekId: string;
  wrap(dek: Uint8Array<ArrayBuffer>): Promise<WrappedKey>;
  unwrap(key: WrappedKey): Promise<Result<Uint8Array<ArrayBuffer>, KmsError>>;
}

const IV_BYTES = 12;

/** KEKs from configuration: `KMS_LOCAL_KEYS=v1:<b64 32 bytes>,v2:<…>`, `KMS_LOCAL_ACTIVE=v2`. */
export class LocalKms implements KeyManagementService {
  readonly activeKekId: string;
  readonly #keks: ReadonlyMap<string, CryptoKey>;

  private constructor(keks: ReadonlyMap<string, CryptoKey>, active: string) {
    this.#keks = keks;
    this.activeKekId = active;
  }

  static async fromConfig(keys: string, active: string): Promise<Result<LocalKms, KmsError>> {
    const parsed: { id: string; raw: Uint8Array<ArrayBuffer> }[] = [];
    for (const entry of keys
      .split(',')
      .map((e) => e.trim())
      .filter(Boolean)) {
      const [id, b64] = entry.split(':', 2);
      const raw = b64 === undefined ? null : fromBase64(b64);
      if (id === undefined || id === '' || raw?.length !== 32) {
        return err({ kind: 'invalid_config', reason: 'each key must be <id>:<base64 of 32 bytes>' });
      }
      parsed.push({ id, raw });
    }
    const imported = await Promise.all(
      parsed.map(async ({ id, raw }) => {
        const key = await crypto.subtle.importKey('raw', raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
        return [id, key] as const;
      }),
    );
    const keks: ReadonlyMap<string, CryptoKey> = new Map(imported);
    if (!keks.has(active))
      return err({ kind: 'invalid_config', reason: `active KEK ${active} not in key list` });
    return ok(new LocalKms(keks, active));
  }

  async wrap(dek: Uint8Array<ArrayBuffer>): Promise<WrappedKey> {
    const kek = this.#keks.get(this.activeKekId);
    if (kek === undefined) throw new Error(`active KEK missing: ${this.activeKekId}`);
    const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
    const ct = new Uint8Array(await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, kek, dek));
    const out = new Uint8Array(IV_BYTES + ct.length);
    out.set(iv);
    out.set(ct, IV_BYTES);
    let s = '';
    for (const b of out) s += String.fromCharCode(b);
    return { kekId: this.activeKekId, wrapped: btoa(s) };
  }

  async unwrap(key: WrappedKey): Promise<Result<Uint8Array<ArrayBuffer>, KmsError>> {
    const kek = this.#keks.get(key.kekId);
    if (kek === undefined) return err({ kind: 'unknown_kek', kekId: key.kekId });
    const raw = fromBase64(key.wrapped);
    if (raw === null || raw.length <= IV_BYTES) return err({ kind: 'unwrap_failed' });
    try {
      const dek = await crypto.subtle.decrypt(
        { name: 'AES-GCM', iv: raw.slice(0, IV_BYTES) },
        kek,
        raw.slice(IV_BYTES),
      );
      return ok(new Uint8Array(dek));
    } catch {
      return err({ kind: 'unwrap_failed' });
    }
  }
}
