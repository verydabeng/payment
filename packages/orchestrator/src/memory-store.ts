import type { PaymentId, ProviderId } from '@payment/core';
import type { PaymentRecord, PaymentStore } from './ports.ts';

/**
 * In-process store for tests and local runs. Production uses one Durable Object per payment.
 * `insert` and `update` run synchronously between read and write, like a Durable Object's input gate,
 * so concurrent callers can't interleave inside them.
 */
export class InMemoryPaymentStore implements PaymentStore {
  readonly records = new Map<PaymentId, PaymentRecord>();
  readonly #byRef = new Map<string, PaymentId>();
  /** Storage operations, for I/O budget tests. */
  readonly io = { reads: 0, writes: 0 };

  get(id: PaymentId): Promise<PaymentRecord | null> {
    this.io.reads++;
    return Promise.resolve(this.records.get(id) ?? null);
  }

  insert(record: PaymentRecord): Promise<{ inserted: boolean; record: PaymentRecord }> {
    const existing = this.records.get(record.payment.id);
    if (existing !== undefined) return Promise.resolve({ inserted: false, record: existing });
    this.#write(record);
    return Promise.resolve({ inserted: true, record });
  }

  update(id: PaymentId, change: (current: PaymentRecord) => PaymentRecord): Promise<PaymentRecord | null> {
    const current = this.records.get(id);
    if (current === undefined) return Promise.resolve(null);
    const next = change(current);
    if (next !== current) this.#write(next);
    return Promise.resolve(next);
  }

  findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null> {
    return Promise.resolve(this.#byRef.get(`${provider}:${providerRef}`) ?? null);
  }

  #write(record: PaymentRecord): void {
    this.io.writes++;
    this.records.set(record.payment.id, record);
    const { provider, providerRef } = record.payment;
    if (provider !== null && providerRef !== null)
      this.#byRef.set(`${provider}:${providerRef}`, record.payment.id);
  }
}
