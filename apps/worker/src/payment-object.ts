import { DurableObject } from 'cloudflare:workers';
import {
  isTerminal,
  type CanonicalEvent,
  type Money,
  type Payment,
  type PaymentId,
  type PaymentStatus,
  type ProviderId,
  type Result,
} from '@payment/core';
import { consoleLogger } from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import {
  Orchestrator,
  type AuthorizeCommand,
  type EventResult,
  type OrchestratorError,
  type PaymentRecord,
  type PaymentStore,
} from '@payment/orchestrator';
import type { Env } from './env.ts';
import { accountsFromEnv, clock, ids, routingFromEnv, RuntimeTransport } from './runtime.ts';

const UNCERTAIN: ReadonlySet<PaymentStatus> = new Set([
  'created',
  'unknown',
  'requires_action',
  'capture_pending',
  'void_pending',
]);
const MAX_ALARM_DELAY_MS = 60 * 60 * 1000;

/**
 * Store for ONE payment, inside its Durable Object. Single writer: no locks, no lost updates.
 * Event dedupe is strongly consistent because events for a payment are applied in its own object.
 */
class DurableStore implements PaymentStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly index: KVNamespace,
  ) {}

  async get(): Promise<PaymentRecord | null> {
    // Our own data, written by `put` below; structured clone preserves bigint money.
    return (await this.storage.get<PaymentRecord>('record')) ?? null;
  }

  async put(record: PaymentRecord): Promise<void> {
    const before = await this.get();
    await this.storage.put('record', record);
    const { provider, providerRef, id } = record.payment;
    if (provider !== null && providerRef !== null && before?.payment.providerRef !== providerRef) {
      await this.index.put(refKey(provider, providerRef), id);
    }
  }

  async findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null> {
    const id = await this.index.get(refKey(provider, providerRef));
    const own = await this.get();
    return id !== null && own?.payment.id === id ? own.payment.id : null;
  }

  async isEventSeen(provider: ProviderId, eventId: string): Promise<boolean> {
    return (await this.storage.get(`evt:${provider}:${eventId}`)) !== undefined;
  }

  async markEventSeen(provider: ProviderId, eventId: string): Promise<void> {
    await this.storage.put(`evt:${provider}:${eventId}`, true);
  }
}

export const refKey = (provider: ProviderId, ref: string): string => `ref:${provider}:${ref}`;

type R<T> = Promise<Result<T, OrchestratorError>>;

export class PaymentObject extends DurableObject<Env> {
  readonly #orchestrator: Orchestrator;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.#orchestrator = new Orchestrator({
      store: new DurableStore(ctx.storage, env.INDEX),
      connectors: CONNECTORS,
      accounts: accountsFromEnv(env),
      transport: new RuntimeTransport(),
      clock,
      ids,
      retry: { maxAttempts: 3, baseDelayMs: 200, sleep: (ms) => scheduler.wait(ms) },
      routing: () => routingFromEnv(env.ROUTING),
    });
  }

  async authorize(cmd: AuthorizeCommand): R<Payment> {
    return this.#after(await this.#orchestrator.authorize(cmd));
  }
  get(id: PaymentId): Promise<Payment | null> {
    return this.#orchestrator.get(id);
  }
  async capture(id: PaymentId, amount: Money | null, key: string): R<Payment> {
    return this.#after(await this.#orchestrator.capture(id, amount, key));
  }
  async void(id: PaymentId, key: string): R<Payment> {
    return this.#after(await this.#orchestrator.void(id, key));
  }
  async refund(id: PaymentId, amount: Money | null, key: string): R<Payment> {
    return this.#after(await this.#orchestrator.refund(id, amount, key));
  }
  async applyEvent(event: CanonicalEvent): R<EventResult> {
    const r = await this.#orchestrator.applyEvent(event);
    await this.#scheduleIfUncertain();
    return r;
  }

  /** Reconciliation without a cron scan: each uncertain payment wakes itself up, with backoff. */
  override async alarm(): Promise<void> {
    const rec = await this.ctx.storage.get<PaymentRecord>('record');
    if (rec === undefined) return;
    const r = await this.#orchestrator.reconcile(rec.payment.id);
    if (!r.ok)
      consoleLogger.log('warn', 'reconcile failed', { payment: rec.payment.id, error: r.error.kind });
    await this.#scheduleIfUncertain();
  }

  async #after(r: Result<Payment, OrchestratorError>): R<Payment> {
    await this.#scheduleIfUncertain();
    return r;
  }

  async #scheduleIfUncertain(): Promise<void> {
    const rec = await this.ctx.storage.get<PaymentRecord>('record');
    const pendingRefund = rec?.payment.refunds.some((r) => r.status === 'pending') ?? false;
    if (
      rec === undefined ||
      (!UNCERTAIN.has(rec.payment.status) && !pendingRefund) ||
      (isTerminal(rec.payment.status) && !pendingRefund)
    ) {
      await this.ctx.storage.delete('alarmAttempt');
      return;
    }
    if ((await this.ctx.storage.getAlarm()) !== null) return;
    const attempt = ((await this.ctx.storage.get<number>('alarmAttempt')) ?? 0) + 1;
    await this.ctx.storage.put('alarmAttempt', attempt);
    await this.ctx.storage.setAlarm(Date.now() + Math.min(MAX_ALARM_DELAY_MS, 30_000 * 2 ** (attempt - 1)));
  }
}
