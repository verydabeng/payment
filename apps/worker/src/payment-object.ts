import { DurableObject } from 'cloudflare:workers';
import type { CanonicalEvent, Money, Payment, PaymentId, ProviderId, Result } from '@payment/core';
import { consoleLogger } from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import {
  DEFAULT_LIMITS,
  DEFAULT_RECOVERY,
  Orchestrator,
  type AuthorizeCommand,
  type EventResult,
  type OrchestratorError,
  type PaymentRecord,
  type PaymentStore,
} from '@payment/orchestrator';
import type { Env } from './env.ts';
import { alarmAt, indexWrites, projectionOf, samePublication, type Projection } from './projection.ts';
import { accountsFromEnv, clock, ids, random, routingFromEnv, transportFor } from './runtime.ts';

const RECORD = 'record';
const PUBLISHED = 'published';

/**
 * Store for ONE payment, inside its Durable Object. Single writer; `insert`/`update` only await
 * storage between read and write, so the input gate makes them atomic. The record and its alarm are
 * written together with no await in between, so the platform commits them as one unit: work that
 * needs a follow-up can never be durable without the alarm that performs it.
 */
class DurableStore implements PaymentStore {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly published: () => Projection | null,
  ) {}

  async get(): Promise<PaymentRecord | null> {
    // Our own data, written below; structured clone preserves bigint money.
    return (await this.storage.get<PaymentRecord>(RECORD)) ?? null;
  }

  async insert(record: PaymentRecord): Promise<{ inserted: boolean; record: PaymentRecord }> {
    const existing = await this.get();
    if (existing !== null) return { inserted: false, record: existing };
    await this.#write(record);
    return { inserted: true, record };
  }

  async update(_id: PaymentId, change: (c: PaymentRecord) => PaymentRecord): Promise<PaymentRecord | null> {
    const current = await this.get();
    if (current === null) return null;
    const next = change(current);
    if (next !== current) await this.#write(next);
    return next;
  }

  /** The gateway found this object through the KV index; confirm the ref really is ours. No KV read. */
  async findByProviderRef(provider: ProviderId, providerRef: string): Promise<PaymentId | null> {
    const own = (await this.get())?.payment;
    return own?.provider === provider && own.providerRef === providerRef ? own.id : null;
  }

  #write(record: PaymentRecord): Promise<unknown> {
    const pending = !samePublication(projectionOf(record), this.published());
    const at = alarmAt(record, pending, Date.now());
    return Promise.all([
      this.storage.put(RECORD, record),
      at === null ? this.storage.deleteAlarm() : this.storage.setAlarm(at),
    ]);
  }
}

type R<T> = Promise<Result<T, OrchestratorError>>;

export class PaymentObject extends DurableObject<Env> {
  readonly #orchestrator: Orchestrator;
  readonly #store: DurableStore;
  #published: Projection | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    void ctx.blockConcurrencyWhile(async () => {
      this.#published = (await ctx.storage.get<Projection>(PUBLISHED)) ?? null;
    });
    this.#store = new DurableStore(ctx.storage, () => this.#published);
    this.#orchestrator = new Orchestrator({
      store: this.#store,
      observer: {
        reviewNeeded: (payment, reason) => {
          consoleLogger.log('error', 'payment needs review', { payment, reason });
        },
      },
      connectors: CONNECTORS,
      accounts: accountsFromEnv(env),
      transport: transportFor(env),
      clock,
      random,
      ids,
      retry: { maxAttempts: 2, baseDelayMs: 200, sleep: (ms) => scheduler.wait(ms) },
      limits: DEFAULT_LIMITS,
      recovery: DEFAULT_RECOVERY,
      routing: () => routingFromEnv(env.ROUTING),
    });
  }

  authorize(cmd: AuthorizeCommand): R<Payment> {
    return this.#then(this.#orchestrator.authorize(cmd));
  }
  get(id: PaymentId): Promise<Payment | null> {
    return this.#orchestrator.get(id);
  }
  capture(id: PaymentId, amount: Money | null, key: string): R<Payment> {
    return this.#then(this.#orchestrator.capture(id, amount, key));
  }
  void(id: PaymentId, key: string): R<Payment> {
    return this.#then(this.#orchestrator.void(id, key));
  }
  refund(id: PaymentId, amount: Money | null, key: string): R<Payment> {
    return this.#then(this.#orchestrator.refund(id, amount, key));
  }
  applyEvent(event: CanonicalEvent): R<EventResult> {
    return this.#then(this.#orchestrator.applyEvent(event));
  }

  /**
   * The payment wakes itself: the primary recovery path (the cron sweep is only a safety net under
   * lost alarms). Never throws: the platform gives up on alarms that keep throwing.
   */
  override async alarm(): Promise<void> {
    await this.heal();
  }

  /** Recovery entry point for the alarm and the cron sweep: reconcile if due, publish, re-arm. */
  async heal(): Promise<void> {
    try {
      const rec = await this.#store.get();
      if (rec !== null) {
        const r = await this.#orchestrator.wake(rec.payment.id);
        const after = await this.#store.get();
        // One line per wake: the recovery signal for dashboards (backlog, attempts, review).
        consoleLogger.log(r.ok ? 'info' : 'warn', 'payment wake', {
          payment: rec.payment.id,
          from: rec.payment.status,
          to: after?.payment.status ?? null,
          attempts: after?.followUp?.attempts ?? null,
          next: after?.followUp?.reason ?? null,
          review: after?.review !== null && after?.review !== undefined,
          error: r.ok ? null : r.error.kind,
        });
      }
    } catch (e) {
      consoleLogger.log('error', 'wake threw', { error: e instanceof Error ? e.name : 'unknown' });
    } finally {
      await this.#publish();
    }
  }

  /** After every call: bring the shared KV index in line with this payment, then re-arm the alarm. */
  async #then<T>(work: R<T>): R<T> {
    const result = await work;
    await this.#publish();
    return result;
  }

  async #publish(): Promise<void> {
    const rec = await this.#store.get();
    const desired = projectionOf(rec);
    const pending = !samePublication(desired, this.#published);
    if (rec !== null && pending) {
      try {
        await Promise.all(
          indexWrites(rec.payment.id, desired, this.#published).map((w) =>
            w.op === 'put'
              ? this.env.INDEX.put(w.key, w.value, { expirationTtl: w.ttlSeconds })
              : this.env.INDEX.delete(w.key),
          ),
        );
        await this.ctx.storage.put(PUBLISHED, desired);
        this.#published = desired;
      } catch (e) {
        // The alarm set with the record retries soon; nothing is lost.
        consoleLogger.log('warn', 'index publish failed', { error: e instanceof Error ? e.name : 'unknown' });
      }
    }
    const at = alarmAt(rec, !samePublication(desired, this.#published), Date.now());
    await (at === null ? this.ctx.storage.deleteAlarm() : this.ctx.storage.setAlarm(at));
  }
}
