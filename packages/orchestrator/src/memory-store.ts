import type { PaymentId, ProviderId } from '@payment/core';
import type { PaymentRecord, PaymentStore } from './ports.ts';

/** In-process store for tests and local runs. Production uses one Durable Object per payment. */
export class InMemoryPaymentStore implements PaymentStore {
  readonly records = new Map<PaymentId, PaymentRecord>();
  readonly #byRef = new Map<string, PaymentId>();
  readonly #events = new Set<string>();

  get(id: PaymentId): Promise<PaymentRecord | null> {
    return Promise.resolve(this.records.get(id) ?? null);
  }

  put(record: PaymentRecord): Promise<void> {
    this.records.set(record.payment.id, record);
    const { provider, providerRef } = record.payment;
    if (provider !== null && providerRef !== null)
      this.#byRef.set(`${provider}:${providerRef}`, record.payment.id);
    return Promise.resolve();
  }

  findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null> {
    return Promise.resolve(this.#byRef.get(`${provider}:${providerRef}`) ?? null);
  }

  isEventSeen(provider: ProviderId, eventId: string): Promise<boolean> {
    return Promise.resolve(this.#events.has(`${provider}:${eventId}`));
  }

  markEventSeen(provider: ProviderId, eventId: string): Promise<void> {
    this.#events.add(`${provider}:${eventId}`);
    return Promise.resolve();
  }
}
