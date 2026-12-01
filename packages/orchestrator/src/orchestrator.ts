import {
  allowsFailover,
  allowsRetry,
  applySnapshot,
  captureDeclined,
  createPayment,
  err,
  markAuthorized,
  markCapturedOnAuth,
  markCapturePending,
  markDeclined,
  markFailed,
  markRequiresAction,
  markUnknown,
  markVoided,
  markVoidPending,
  ok,
  pinProvider,
  planCapture,
  planRefund,
  planVoid,
  recordCapture,
  unpinProvider,
  upsertRefund,
  voidDeclined,
  type CanonicalEvent,
  type CaptureMode,
  type Money,
  type Outcome,
  type Payment,
  type PaymentError,
  type PaymentId,
  type ProviderId,
  type ProviderSnapshot,
  type RefundSnapshot,
  type Result,
  type TenantId,
} from '@payment/core';
import { runFlow, type Connector, type ConnectorContext, type FlowSpec } from '@payment/connector-kit';
import type { OperationRecord, OrchestratorDeps, PaymentRecord } from './ports.ts';

export type OrchestratorError =
  | { readonly kind: 'not_found' }
  | { readonly kind: 'idempotency_mismatch' }
  | { readonly kind: 'payment'; readonly error: PaymentError }
  | { readonly kind: 'no_route' }
  | { readonly kind: 'not_configured'; readonly provider: ProviderId }
  /** The provider definitely did not perform the operation (declined, rejected, or unavailable). */
  | { readonly kind: 'provider_refused'; readonly outcome: Outcome<unknown> };

type R<T> = Result<T, OrchestratorError>;

export interface AuthorizeCommand {
  readonly paymentId: PaymentId;
  readonly tenantId: TenantId;
  readonly amount: Money;
  readonly captureMode: CaptureMode;
  readonly merchantReference: string;
  /** Provider id -> provider-scoped token. */
  readonly tokens: Readonly<Record<string, string>>;
  readonly returnUrl: string | null;
  readonly requestHash: string;
}

export type EventResult = 'applied' | 'ignored' | 'duplicate';

const fromPayment = <T>(r: Result<T, PaymentError>): R<T> =>
  r.ok ? r : err({ kind: 'payment', error: r.error });

/**
 * The payment orchestrator. Rules (docs/adr/0001, proven in models/PaymentLifecycle.tla):
 * - persist the attempt BEFORE calling a provider;
 * - retry the same attempt (same idempotency key) on retryable/ambiguous;
 * - fail over only when the call provably did not execute, and never after any ambiguous try;
 * - ambiguous -> unknown -> reconciliation; webhooks are applied as monotonic snapshots.
 */
export class Orchestrator {
  readonly #d: OrchestratorDeps;

  constructor(deps: OrchestratorDeps) {
    this.#d = deps;
  }

  async get(id: PaymentId): Promise<Payment | null> {
    return (await this.#d.store.get(id))?.payment ?? null;
  }

  // ---- authorisation ----------------------------------------------------------------------------

  async authorize(cmd: AuthorizeCommand): Promise<R<Payment>> {
    const existing = await this.#d.store.get(cmd.paymentId);
    if (existing !== null) {
      return existing.requestHash === cmd.requestHash
        ? ok(existing.payment)
        : err({ kind: 'idempotency_mismatch' });
    }
    const created = createPayment({
      id: cmd.paymentId,
      tenantId: cmd.tenantId,
      merchantReference: cmd.merchantReference,
      amount: cmd.amount,
      captureMode: cmd.captureMode,
      now: this.#d.clock.now(),
    });
    if (!created.ok) return fromPayment(created);
    const rec: PaymentRecord = {
      payment: created.value,
      requestHash: cmd.requestHash,
      tokens: cmd.tokens,
      returnUrl: cmd.returnUrl,
      attempt: null,
      triedProviders: [],
      operations: {},
    };
    await this.#d.store.put(rec);
    const routed = await this.#route(rec);
    return routed.ok ? ok(routed.value.payment) : routed;
  }

  async #route(start: PaymentRecord): Promise<R<PaymentRecord>> {
    let rec = start;
    for (const provider of this.#candidates(rec)) {
      const target = await this.#target(rec.payment.tenantId, provider);
      if (!target.ok) continue;
      const pinned = pinProvider(rec.payment, provider, this.#d.clock.now());
      if (!pinned.ok) return fromPayment(pinned);
      rec = {
        ...rec,
        payment: pinned.value,
        attempt: { id: this.#d.ids.attemptId(), provider },
        triedProviders: [...rec.triedProviders, provider],
      };
      await this.#d.store.put(rec); // the pin + attempt id must be durable before anything is sent
      const sent = await this.#sendAuthorize(rec, target.value.connector, target.value.ctx);
      if (!sent.ok) return sent;
      rec = sent.value;
      if (rec.payment.status !== 'created') return ok(rec);
      // still `created`: the provider provably did nothing; try the next one
    }
    const failed = markFailed(rec.payment, this.#d.clock.now());
    if (!failed.ok) return fromPayment(failed);
    rec = { ...rec, payment: failed.value };
    await this.#d.store.put(rec);
    return ok(rec);
  }

  #candidates(rec: PaymentRecord): readonly ProviderId[] {
    const ccy = rec.payment.amount.currency;
    return this.#d.routing(rec.payment.tenantId).filter((id) => {
      const c = this.#connector(id);
      return (
        c !== null &&
        !rec.triedProviders.includes(id) &&
        rec.tokens[id] !== undefined &&
        (c.capabilities.currencies === 'any' || c.capabilities.currencies.has(ccy))
      );
    });
  }

  async #sendAuthorize(
    rec: PaymentRecord,
    connector: Connector,
    ctx: ConnectorContext,
  ): Promise<R<PaymentRecord>> {
    const { attempt, payment } = rec;
    const token = attempt === null ? undefined : rec.tokens[attempt.provider];
    if (attempt === null || token === undefined) return err({ kind: 'no_route' });
    const outcome = await this.#call(
      connector.flows.authorize,
      {
        attemptId: attempt.id,
        paymentId: payment.id,
        amount: payment.amount,
        captureMode: payment.captureMode,
        token,
        merchantReference: payment.merchantReference,
        returnUrl: rec.returnUrl,
      },
      ctx,
    );
    const next = this.#applyAuthorize(rec, outcome);
    if (!next.ok) return next;
    await this.#d.store.put(next.value);
    return next;
  }

  #applyAuthorize(rec: PaymentRecord, o: Outcome<ProviderSnapshot>): R<PaymentRecord> {
    const p = rec.payment;
    const now = this.#d.clock.now();
    const set = (r: Result<Payment, PaymentError>): R<PaymentRecord> =>
      r.ok ? ok({ ...rec, payment: r.value }) : fromPayment(r);
    const stillUnknown = p.status === 'unknown';
    switch (o.kind) {
      case 'success': {
        const s = o.value;
        if (s.status === 'authorized') return set(markAuthorized(p, s.providerRef, now));
        if (s.status === 'captured') return set(markCapturedOnAuth(p, s.providerRef, now));
        const applied = applySnapshot(p, s, now);
        return applied.kind === 'applied'
          ? ok({ ...rec, payment: applied.payment })
          : set(markUnknown(p, now, s.providerRef));
      }
      case 'pending':
        return stillUnknown ? ok(rec) : set(markUnknown(p, now, o.value.providerRef));
      case 'action_required':
        return set(markRequiresAction(p, o.value.providerRef, o.action, now));
      case 'declined':
        return set(markDeclined(p, o.reason, now));
      case 'rejected':
      case 'retryable':
        // An earlier attempt for this payment may have executed: never fail over from `unknown`.
        if (stillUnknown) return ok(rec);
        if (allowsFailover(o)) {
          const unpinned = unpinProvider(p, now);
          return unpinned.ok ? ok({ ...rec, payment: unpinned.value, attempt: null }) : fromPayment(unpinned);
        }
        return set(markFailed(p, now));
      case 'ambiguous':
        return stillUnknown ? ok(rec) : set(markUnknown(p, now));
    }
  }

  // ---- post-authorisation -------------------------------------------------------------------------

  async capture(id: PaymentId, requested: Money | null, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'capture', idempotencyKey, async (rec, t, op, opKey) => {
      const now = this.#d.clock.now();
      const p = rec.payment;
      let amount = op.amount ?? null;
      if (amount === null) {
        const plan = planCapture(p, requested, t.connector.capabilities);
        if (!plan.ok) return fromPayment(plan);
        amount = plan.value;
      }
      const o = await this.#call(
        t.connector.flows.capture,
        { idempotencyKey: op.providerKey, providerRef: p.providerRef ?? '', amount },
        t.ctx,
      );
      switch (o.kind) {
        case 'success':
          return this.#done(rec, opKey, recordCapture(p, amount, now), true, amount);
        case 'pending':
        case 'action_required':
          return this.#done(
            rec,
            opKey,
            p.status === 'capture_pending' ? ok(p) : markCapturePending(p, now),
            true,
            amount,
          );
        case 'ambiguous':
          return this.#done(
            rec,
            opKey,
            p.status === 'capture_pending' ? ok(p) : markCapturePending(p, now),
            false,
            amount,
          );
        case 'declined':
        case 'rejected':
        case 'retryable':
          if (p.status === 'capture_pending')
            await this.#d.store.put({ ...rec, payment: unwrapOr(captureDeclined(p, now), p) });
          return err({ kind: 'provider_refused', outcome: o });
      }
    });
  }

  async void(id: PaymentId, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'void', idempotencyKey, async (rec, t, op, opKey) => {
      const now = this.#d.clock.now();
      const p = rec.payment;
      const plan = p.status === 'void_pending' ? ok(null) : planVoid(p);
      if (!plan.ok) return fromPayment(plan);
      const o = await this.#call(
        t.connector.flows.void,
        { idempotencyKey: op.providerKey, providerRef: p.providerRef ?? '' },
        t.ctx,
      );
      switch (o.kind) {
        case 'success':
          return this.#done(rec, opKey, markVoided(p, now), true, null);
        case 'pending':
        case 'action_required':
          return this.#done(
            rec,
            opKey,
            p.status === 'void_pending' ? ok(p) : markVoidPending(p, now),
            true,
            null,
          );
        case 'ambiguous':
          return this.#done(
            rec,
            opKey,
            p.status === 'void_pending' ? ok(p) : markVoidPending(p, now),
            false,
            null,
          );
        case 'declined':
        case 'rejected':
        case 'retryable':
          if (p.status === 'void_pending')
            await this.#d.store.put({ ...rec, payment: unwrapOr(voidDeclined(p, now), p) });
          return err({ kind: 'provider_refused', outcome: o });
      }
    });
  }

  async refund(id: PaymentId, requested: Money | null, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'refund', idempotencyKey, async (start, t, op, opKey) => {
      let rec = start;
      const now = this.#d.clock.now();
      let p = rec.payment;
      let refundId = op.refundId ?? null;
      let amount = op.amount ?? null;
      if (refundId === null || amount === null) {
        const plan = planRefund(p, requested, t.connector.capabilities);
        if (!plan.ok) return fromPayment(plan);
        amount = plan.value;
        refundId = this.#d.ids.refundId();
        // Reserve the amount before sending, so concurrent refunds can't exceed what was captured.
        const reserved = upsertRefund(
          p,
          { id: refundId, refundAmount: amount, status: 'pending', providerRefundRef: null, createdAt: now },
          now,
        );
        if (!reserved.ok) return fromPayment(reserved);
        p = reserved.value;
        rec = { ...rec, payment: p, operations: { ...rec.operations, [opKey]: { ...op, refundId, amount } } };
        await this.#d.store.put(rec);
      }
      const refund = p.refunds.find((r) => r.id === refundId);
      if (refund === undefined) return err({ kind: 'not_found' });
      const o = await this.#call(
        t.connector.flows.refund,
        { idempotencyKey: op.providerKey, providerRef: p.providerRef ?? '', amount },
        t.ctx,
      );
      const update = (s: RefundSnapshot['status'], ref: string | null) =>
        upsertRefund(p, { ...refund, status: s, providerRefundRef: ref ?? refund.providerRefundRef }, now);
      switch (o.kind) {
        case 'success':
        case 'pending':
        case 'action_required':
          return this.#done(rec, opKey, update(o.value.status, o.value.providerRefundRef), true, amount);
        case 'ambiguous':
          return this.#done(rec, opKey, ok(p), false, amount);
        case 'declined':
        case 'rejected':
        case 'retryable':
          await this.#d.store.put({
            ...rec,
            payment: unwrapOr(update('failed', null), p),
            operations: this.#markDone(rec, opKey),
          });
          return err({ kind: 'provider_refused', outcome: o });
      }
    });
  }

  /** Shared shell for capture/void/refund: idempotent per caller key, resumable after a crash. */
  async #operation(
    id: PaymentId,
    kind: OperationRecord['kind'],
    idempotencyKey: string,
    run: (
      rec: PaymentRecord,
      t: { connector: Connector; ctx: ConnectorContext },
      op: OperationRecord,
      opKey: string,
    ) => Promise<R<PaymentRecord>>,
  ): Promise<R<Payment>> {
    let rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const provider = rec.payment.provider;
    if (provider === null || rec.payment.providerRef === null) {
      return err({
        kind: 'payment',
        error: { kind: 'invalid_operation', operation: kind, status: rec.payment.status },
      });
    }
    const opKey = `${kind}:${idempotencyKey}`;
    let op = rec.operations[opKey];
    if (op?.done === true) return ok(rec.payment);
    const t = await this.#target(rec.payment.tenantId, provider);
    if (!t.ok) return t;
    if (op === undefined) {
      op = { kind, providerKey: this.#d.ids.attemptId(), refundId: null, amount: null, done: false };
      rec = { ...rec, operations: { ...rec.operations, [opKey]: op } };
      // amounts are planned inside `run`; the provider key is durable before any call
      await this.#d.store.put(rec);
    }
    const result = await run(rec, t.value, op, opKey);
    return result.ok ? ok(result.value.payment) : result;
  }

  #markDone(rec: PaymentRecord, opKey: string): PaymentRecord['operations'] {
    const op = rec.operations[opKey];
    return op === undefined ? rec.operations : { ...rec.operations, [opKey]: { ...op, done: true } };
  }

  async #done(
    rec: PaymentRecord,
    opKey: string,
    next: Result<Payment, PaymentError>,
    done: boolean,
    amount: Money | null,
  ): Promise<R<PaymentRecord>> {
    if (!next.ok) return fromPayment(next);
    const op = rec.operations[opKey];
    const operations =
      op === undefined
        ? rec.operations
        : { ...rec.operations, [opKey]: { ...op, done, amount: op.amount ?? amount } };
    const updated: PaymentRecord = { ...rec, payment: next.value, operations };
    await this.#d.store.put(updated);
    return ok(updated);
  }

  // ---- webhooks & reconciliation -----------------------------------------------------------------

  async applyEvent(event: CanonicalEvent): Promise<R<EventResult>> {
    const { store } = this.#d;
    if (await store.isEventSeen(event.provider, event.providerEventId)) return ok('duplicate');
    const result = await this.#applyEventOnce(event);
    // Mark seen only after success: a failed apply must be retried by the provider (or the queue).
    if (result.ok) await store.markEventSeen(event.provider, event.providerEventId);
    return result;
  }

  async #applyEventOnce(event: CanonicalEvent): Promise<R<EventResult>> {
    const now = this.#d.clock.now();
    const ref = event.payment?.providerRef ?? event.refund?.providerPaymentRef ?? event.resyncRef;
    if (ref === null) return ok('ignored');
    const id = await this.#d.store.findByProviderRef(event.provider, ref);
    if (id === null) return err({ kind: 'not_found' });
    if (event.resyncRef !== null) {
      const r = await this.reconcile(id);
      return r.ok ? ok('applied') : r;
    }
    const rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    if (event.payment !== null) {
      const applied = applySnapshot(rec.payment, event.payment, now);
      if (applied.kind === 'ignored') return ok('ignored');
      await this.#d.store.put({ ...rec, payment: applied.payment });
      return ok('applied');
    }
    if (event.refund !== null) return this.#applyRefund(rec, event.refund);
    return ok('ignored');
  }

  async #applyRefund(rec: PaymentRecord, s: RefundSnapshot): Promise<R<EventResult>> {
    const refund = rec.payment.refunds.find((r) => r.providerRefundRef === s.providerRefundRef);
    // Refunds only move forward: pending -> succeeded | failed.
    if (refund?.status !== 'pending' || s.status === 'pending') return ok('ignored');
    const next = upsertRefund(rec.payment, { ...refund, status: s.status }, this.#d.clock.now());
    if (!next.ok) return fromPayment(next);
    await this.#d.store.put({ ...rec, payment: next.value });
    return ok('applied');
  }

  /** Resolve uncertainty by asking the provider. Safe to run any number of times. */
  async reconcile(id: PaymentId): Promise<R<Payment>> {
    let rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const p = rec.payment;
    const provider = p.provider;
    if (provider === null) return ok(p);
    const t = await this.#target(p.tenantId, provider);
    if (!t.ok) return t;

    if (
      p.providerRef === null &&
      rec.attempt !== null &&
      (p.status === 'created' || p.status === 'unknown')
    ) {
      // We never learned the provider's id: replay the SAME attempt. The idempotency key makes this safe.
      const sent = await this.#sendAuthorize(rec, t.value.connector, t.value.ctx);
      if (!sent.ok) return sent;
      rec = sent.value;
      if (rec.payment.status === 'created') {
        const routed = await this.#route(rec);
        return routed.ok ? ok(routed.value.payment) : routed;
      }
      return ok(rec.payment);
    }

    if (
      p.providerRef !== null &&
      ['created', 'unknown', 'requires_action', 'capture_pending', 'void_pending'].includes(p.status)
    ) {
      const o = await this.#call(t.value.connector.flows.sync, { providerRef: p.providerRef }, t.value.ctx);
      const now = this.#d.clock.now();
      if (o.kind === 'success' || o.kind === 'pending' || o.kind === 'action_required') {
        const applied = applySnapshot(p, o.value, now);
        if (applied.kind === 'applied') rec = { ...rec, payment: applied.payment };
      } else if (o.kind === 'declined' && (p.status === 'unknown' || p.status === 'requires_action')) {
        const d = markDeclined(p, o.reason, now);
        if (d.ok) rec = { ...rec, payment: d.value };
      }
    }

    for (const refund of rec.payment.refunds) {
      if (
        refund.status !== 'pending' ||
        refund.providerRefundRef === null ||
        rec.payment.providerRef === null
      )
        continue;
      const o = await this.#call(
        t.value.connector.flows.refundSync,
        {
          providerRefundRef: refund.providerRefundRef,
          providerPaymentRef: rec.payment.providerRef,
          currency: refund.refundAmount.currency,
        },
        t.value.ctx,
      );
      if (o.kind === 'success' && o.value.status !== 'pending') {
        const next = upsertRefund(rec.payment, { ...refund, status: o.value.status }, this.#d.clock.now());
        if (next.ok) rec = { ...rec, payment: next.value };
      }
    }
    await this.#d.store.put(rec);
    return ok(rec.payment);
  }

  // ---- plumbing -------------------------------------------------------------------------------------

  #connector(id: ProviderId): Connector | null {
    return this.#d.connectors.find((c) => c.id === id) ?? null;
  }

  async #target(
    tenant: TenantId,
    provider: ProviderId,
  ): Promise<R<{ connector: Connector; ctx: ConnectorContext }>> {
    const connector = this.#connector(provider);
    const ctx = connector === null ? null : await this.#d.accounts.resolve(tenant, provider);
    return connector === null || ctx === null
      ? err({ kind: 'not_configured', provider })
      : ok({ connector, ctx });
  }

  /** One provider call with same-key retries. Any ambiguous try taints the final result. */
  async #call<In, Out>(flow: FlowSpec<In, Out>, input: In, ctx: ConnectorContext): Promise<Outcome<Out>> {
    const { retry, transport } = this.#d;
    let sawAmbiguous = false;
    for (let attempt = 1; ; attempt++) {
      const o = await runFlow(flow, input, ctx, transport);
      if (o.kind === 'ambiguous') sawAmbiguous = true;
      if (!allowsRetry(o) || attempt >= retry.maxAttempts) {
        return sawAmbiguous && allowsFailover(o)
          ? { kind: 'ambiguous', message: `earlier try ambiguous; last: ${o.kind}` }
          : o;
      }
      const hinted = o.kind === 'retryable' ? o.retryAfterMs : null;
      await retry.sleep(hinted ?? retry.baseDelayMs * 2 ** (attempt - 1));
    }
  }
}

function unwrapOr<T>(r: Result<T, unknown>, fallback: T): T {
  return r.ok ? r.value : fallback;
}
