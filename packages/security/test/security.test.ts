import { describe, expect, it } from 'vitest';
import { instant, parseTenantId, SecretValue, type Instant } from '@payment/core';
import {
  issueApiKey,
  LocalKms,
  open,
  revoke,
  rewrap,
  seal,
  startRotation,
  toBase64,
  verifyApiKey,
  type ApiKeyRecord,
} from '@payment/security';

const key32 = (fill: number): string => toBase64(new Uint8Array(32).fill(fill));
const at = (ms: number): Instant => {
  const r = instant(ms);
  if (!r.ok) throw new Error('instant');
  return r.value;
};
async function kms(keys: string, active: string): Promise<LocalKms> {
  const r = await LocalKms.fromConfig(keys, active);
  if (!r.ok) throw new Error(r.error.kind);
  return r.value;
}

describe('envelope encryption', () => {
  it('round-trips and never stores plaintext', async () => {
    const k = await kms(`v1:${key32(1)}`, 'v1');
    const sealed = await seal(k, new SecretValue('sk_test_123'), 't1|stripe|acct_1');
    expect(JSON.stringify(sealed)).not.toContain('sk_test_123');
    const opened = await open(k, sealed, 't1|stripe|acct_1');
    expect(opened.ok && opened.value.reveal()).toBe('sk_test_123');
  });

  it('binds ciphertext to its row: wrong AAD fails', async () => {
    const k = await kms(`v1:${key32(1)}`, 'v1');
    const sealed = await seal(k, new SecretValue('x'), 't1|stripe|acct_1');
    expect(await open(k, sealed, 't2|stripe|acct_1')).toEqual({
      ok: false,
      error: { kind: 'decrypt_failed' },
    });
  });

  it('KEK rotation: rewrap moves to the new KEK, after which the old KEK can be removed', async () => {
    const v1 = await kms(`v1:${key32(1)}`, 'v1');
    const sealed = await seal(v1, new SecretValue('secret'), 'aad');
    const both = await kms(`v1:${key32(1)},v2:${key32(2)}`, 'v2');
    const moved = await rewrap(both, sealed);
    if (!moved.ok) throw new Error('rewrap');
    expect(moved.value.dek.kekId).toBe('v2');
    expect(moved.value.ciphertext).toBe(sealed.ciphertext);
    const v2Only = await kms(`v2:${key32(2)}`, 'v2');
    expect((await open(v2Only, moved.value, 'aad')).ok).toBe(true);
    expect(await open(v2Only, sealed, 'aad')).toEqual({
      ok: false,
      error: { kind: 'unknown_kek', kekId: 'v1' },
    });
  });

  it('rejects malformed KEK config', async () => {
    expect((await LocalKms.fromConfig('v1:short', 'v1')).ok).toBe(false);
    expect((await LocalKms.fromConfig(`v1:${key32(1)}`, 'v9')).ok).toBe(false);
  });
});

describe('api keys', () => {
  const pepper = new SecretValue('pepper');
  const parsed = parseTenantId('tenant_1');
  if (!parsed.ok) throw new Error('tenant');
  const tenant = parsed.value;

  async function issued() {
    const { plaintext, record } = await issueApiKey(pepper, tenant, 'test', ['payments:write']);
    const db = new Map<string, ApiKeyRecord>([[record.keyId, record]]);
    const lookup = (id: string) => Promise.resolve(db.get(id) ?? null);
    return { plaintext, record, db, lookup };
  }

  it('stores only a hash and verifies the presented key', async () => {
    const { plaintext, record, lookup } = await issued();
    expect(JSON.stringify(record)).not.toContain(plaintext.reveal().split('_')[3]);
    expect(plaintext.reveal()).toMatch(/^pk_test_/);
    expect((await verifyApiKey(pepper, plaintext.reveal(), lookup, at(0))).ok).toBe(true);
  });

  it('rejects a wrong secret, malformed keys and a wrong pepper', async () => {
    const { plaintext, lookup } = await issued();
    const wrong = plaintext.reveal().slice(0, -1) + (plaintext.reveal().endsWith('A') ? 'B' : 'A');
    expect(await verifyApiKey(pepper, wrong, lookup, at(0))).toMatchObject({
      ok: false,
      error: { kind: 'bad_secret' },
    });
    expect(await verifyApiKey(pepper, 'Bearer nope', lookup, at(0))).toMatchObject({
      ok: false,
      error: { kind: 'malformed' },
    });
    expect(await verifyApiKey(new SecretValue('other'), plaintext.reveal(), lookup, at(0))).toMatchObject({
      ok: false,
    });
  });

  it('rotation keeps the old key valid until the grace period ends; revoke is immediate', async () => {
    const { plaintext, record, db, lookup } = await issued();
    const rotating = startRotation(record, at(1000), 60_000);
    if (!rotating.ok) throw new Error('rotation');
    db.set(record.keyId, rotating.value);
    expect((await verifyApiKey(pepper, plaintext.reveal(), lookup, at(60_999))).ok).toBe(true);
    expect(await verifyApiKey(pepper, plaintext.reveal(), lookup, at(61_000))).toMatchObject({
      ok: false,
      error: { kind: 'expired' },
    });
    db.set(record.keyId, revoke(record));
    expect(await verifyApiKey(pepper, plaintext.reveal(), lookup, at(0))).toMatchObject({
      ok: false,
      error: { kind: 'revoked' },
    });
  });
});
