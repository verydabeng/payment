import {
  allowsFailover,
  allowsRetry,
  applySnapshot,
  captureDeclined,
  createPayment,
  err,
  isTerminal,
  later,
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
  type Instant,
  type Money,
  type Outcome,
  type Payment,
  type PaymentError,
  type PaymentId,
  type ProviderId,
  type ProviderSnapshot,
  type RefundId,
  type RefundSnapshot,
  type Result,
  type TenantId,
} from '@payment/core';
import { runFlow, type Connector, type ConnectorContext, type FlowSpec } from '@payment/connector-kit';
import type { OperationRecord, OrchestratorDeps, PaymentRecord } from './ports.ts';
import { afterWake, followUpFor } from './recovery.ts';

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

interface Target {
  readonly connector: Connector;
  readonly ctx: ConnectorContext;
}

/** The call was not started: too little of the request budget was left. The payment's alarm resumes it. */
const DEFERRED = 'deferred';
type CallResult<T> = Outcome<T> | typeof DEFERRED;

/** Provider event ids remembered per payment for dedupe. Bounded so storage never grows with traffic. */
export const SEEN_EVENTS_KEPT = 64;

const fromPayment = <T>(r: Result<T, PaymentError>): R<T> =>
  r.ok ? r : err({ kind: 'payment', error: r.error });

/**
 * The payment orchestrator. Rules (docs/adr/0001 + 0006, proven in models/):
 * - every write is an atomic read-modify-write of the CURRENT record (no stale overwrite);
 * - the intent (attempt / operation with its amount and key) is durable BEFORE a provider call, and
 *   the follow-up alarm is committed in that same write, so a crash at any point is recoverable;
 * - retry the same attempt (same idempotency key); fail over only when the call provably did not
 *   execute, never after any ambiguous try, and never resend past the provider's idempotency window;
 * - webhooks and polls are applied as monotonic snapshots.
 */
export class Orchestrator {
  readonly #d: OrchestratorDeps;
  /**
   * Single flight per payment operation within this instance (one instance per payment object in
   * production). A duplicate request or reconciliation joins the call in flight instead of racing it
   * with the same idempotency key, which providers answer with 409.
   */
  readonly #inflight = new Map<string, Promise<R<PaymentRecord>>>();

  constructor(deps: OrchestratorDeps) {
    if (deps.recovery.baseDelayMs <= deps.limits.budgetMs) {
      throw new Error(
        'recovery.baseDelayMs is not above limits.budgetMs: an alarm could fire while the request that set it still runs',
      );
    }
    this.#d = deps;
  }

  async get(id: PaymentId): Promise<Payment | null> {
    return (await this.#d.store.get(id))?.payment ?? null;
  }

  // ---- authorisation ----------------------------------------------------------------------------

  async authorize(cmd: AuthorizeCommand): Promise<R<Payment>> {
    const now = this.#now();
    const deadline = this.#deadline(now);
    const created = createPayment({
      id: cmd.paymentId,
      tenantId: cmd.tenantId,
      merchantReference: cmd.merchantReference,
      amount: cmd.amount,
      captureMode: cmd.captureMode,
      now,
    });
    if (!created.ok) return fromPayment(created);
    const draft: PaymentRecord = {
      payment: created.value,
      requestHash: cmd.requestHash,
      tokens: cmd.tokens,
      returnUrl: cmd.returnUrl,
      attempt: null,
      triedProviders: [],
      operations: {},
      followUp: null,
      review: null,
      seenEvents: [],
    };
    // Choose the first provider before the first write, so the pin and attempt id are durable in it.
    const first = await this.#nextRoute(draft);
    const initial = first === null ? this.#fail(draft, now) : this.#pin(draft, first.provider, now);
    if (!initial.ok) return initial;
    const { inserted, record } = await this.#d.store.insert(this.#finalize(initial.value, now));
    if (!inserted) {
      return record.requestHash === cmd.requestHash
        ? ok(record.payment)
        : err({ kind: 'idempotency_mismatch' });
    }
    if (first === null) return ok(record.payment);
    const done = await this.#single(`${record.payment.id}:auth`, () =>
      this.#route(record, first.target, deadline),
    );
    return done.ok ? ok(done.value.payment) : done;
  }

  /** Send the pinned attempt; if the provider provably did nothing, pin the next provider and continue. */
  async #route(rec: PaymentRecord, target: Target, deadline: Instant): Promise<R<PaymentRecord>> {
    const sent = await this.#sendAuthorize(rec, target, deadline);
    if (!sent.ok) return sent;
    const after = sent.value;
    if (after.payment.status !== 'created' || after.attempt !== null) return sent;
    // Out of budget: leave it `created` and unpinned; the alarm continues routing.
    if (this.#remaining(deadline) < this.#d.limits.minCallMs) return sent;
    const next = await this.#nextRoute(after);
    const moved = await this.#change(after.payment.id, (cur, now) => {
      if (cur.payment.status !== 'created' || cur.attempt !== null) return ok(cur);
      return next === null ? this.#fail(cur, now) : this.#pin(cur, next.provider, now);
    });
    if (!moved.ok || next === null || moved.value.attempt?.provider !== next.provider) return moved;
    return this.#route(moved.value, next.target, deadline);
  }

  async #sendAuthorize(rec: PaymentRecord, target: Target, deadline: Instant): Promise<R<PaymentRecord>> {
    const { attempt, payment } = rec;
    const token = attempt === null ? undefined : rec.tokens[attempt.provider];
    if (attempt === null || token === undefined) return err({ kind: 'no_route' });
    const o = await this.#call(
      target.connector.flows.authorize,
      {
        attemptId: attempt.id,
        paymentId: payment.id,
        amount: payment.amount,
        captureMode: payment.captureMode,
        token,
        merchantReference: payment.merchantReference,
        returnUrl: rec.returnUrl,
      },
      target.ctx,
      deadline,
    );
    return this.#change(payment.id, (cur, now) =>
      o === DEFERRED || cur.attempt?.id !== attempt.id ? ok(cur) : applyAuthorize(cur, o, now),
    );
  }

  async #nextRoute(rec: PaymentRecord): Promise<{ provider: ProviderId; target: Target } | null> {
    const ccy = rec.payment.amount.currency;
    const candidates = this.#d.routing(rec.payment.tenantId).filter((id) => {
      const c = this.#connector(id);
      return (
        c !== null &&
        !rec.triedProviders.includes(id) &&
        rec.tokens[id] !== undefined &&
        (c.capabilities.currencies === 'any' || c.capabilities.currencies.has(ccy))
      );
    });
    const targets = await Promise.all(candidates.map((p) => this.#target(rec.payment.tenantId, p)));
    const i = targets.findIndex((t) => t.ok);
    const target = targets[i];
    const provider = candidates[i];
    return target?.ok === true && provider !== undefined ? { provider, target: target.value } : null;
  }

  #pin(rec: PaymentRecord, provider: ProviderId, now: Instant): R<PaymentRecord> {
    const pinned = pinProvider(rec.payment, provider, now);
    if (!pinned.ok) return fromPayment(pinned);
    return ok({
      ...rec,
      payment: pinned.value,
      attempt: { id: this.#d.ids.attemptId(), provider, createdAt: now },
      triedProviders: [...rec.triedProviders, provider],
    });
  }

  #fail(rec: PaymentRecord, now: Instant): R<PaymentRecord> {
    const failed = markFailed(rec.payment, now);
    return failed.ok ? ok({ ...rec, payment: failed.value }) : fromPayment(failed);
  }

  // ---- capture / void / refund ------------------------------------------------------------------

  capture(id: PaymentId, requested: Money | null, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'capture', idempotencyKey, requested);
  }

  void(id: PaymentId, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'void', idempotencyKey, null);
  }

  refund(id: PaymentId, requested: Money | null, idempotencyKey: string): Promise<R<Payment>> {
    return this.#operation(id, 'refund', idempotencyKey, requested);
  }

  /** Shared shell: plan + record the intent (one write), send, commit the outcome (one write). */
  async #operation(
    id: PaymentId,
    kind: OperationRecord['kind'],
    idempotencyKey: string,
    requested: Money | null,
  ): Promise<R<Payment>> {
    const deadline = this.#deadline(this.#now());
    const rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const { provider, providerRef, status } = rec.payment;
    if (provider === null || providerRef === null) {
      return err({ kind: 'payment', error: { kind: 'invalid_operation', operation: kind, status } });
    }
    const t = await this.#target(rec.payment.tenantId, provider);
    if (!t.ok) return t;
    const opKey = `${kind}:${idempotencyKey}`;
    const fresh = rec.operations[opKey] === undefined;
    const intent = await this.#change(id, (cur, now) =>
      cur.operations[opKey] === undefined
        ? this.#plan(cur, kind, opKey, requested, t.value.connector, now)
        : ok(cur),
    );
    if (!intent.ok) return intent;
    const op = intent.value.operations[opKey];
    if (op === undefined || op.done) return ok(intent.value.payment);
    const sent = await this.#single(`${id}:${opKey}`, () =>
      this.#send(intent.value, opKey, t.value, deadline, !fresh),
    );
    return sent.ok ? ok(sent.value.payment) : sent;
  }

  #plan(
    cur: PaymentRecord,
    kind: OperationRecord['kind'],
    opKey: string,
    requested: Money | null,
    connector: Connector,
    now: Instant,
  ): R<PaymentRecord> {
    const p = cur.payment;
    const base = { providerKey: this.#d.ids.attemptId(), done: false, createdAt: now };
    switch (kind) {
      case 'capture': {
        const amount = planCapture(p, requested, connector.capabilities);
        return amount.ok
          ? ok(withOp(cur, opKey, { ...base, kind, amount: amount.value }))
          : fromPayment(amount);
      }
      case 'void': {
        const plan = planVoid(p);
        return plan.ok ? ok(withOp(cur, opKey, { ...base, kind })) : fromPayment(plan);
      }
      case 'refund': {
        const amount = planRefund(p, requested, connector.capabilities);
        if (!amount.ok) return fromPayment(amount);
        const refundId = this.#d.ids.refundId();
        // Reserve in the same write as the intent, so concurrent refunds can't exceed the capture.
        const reserved = upsertRefund(
          p,
          {
            id: refundId,
            refundAmount: amount.value,
            status: 'pending',
            providerRefundRef: null,
            createdAt: now,
          },
          now,
        );
        if (!reserved.ok) return fromPayment(reserved);
        return ok(
          withOp({ ...cur, payment: reserved.value }, opKey, {
            ...base,
            kind,
            amount: amount.value,
            refundId,
          }),
        );
      }
    }
  }

  /** Send a recorded operation (first time, or resumed by reconciliation) and commit its outcome. */
  async #send(
    rec: PaymentRecord,
    opKey: string,
    t: Target,
    deadline: Instant,
    resumed: boolean,
  ): Promise<R<PaymentRecord>> {
    const op = rec.operations[opKey];
    const providerRef = rec.payment.providerRef;
    if (op === undefined || op.done || providerRef === null) return ok(rec);
    if (resumed && this.#now() - op.createdAt > t.connector.capabilities.idempotencyWindowMs) {
      return this.#flag(
        rec.payment.id,
        `${opKey} outlived the provider's idempotency window; resending could execute it twice`,
      );
    }
    const { flows } = t.connector;
    const key = op.providerKey;
    switch (op.kind) {
      case 'capture': {
        const amount = op.amount;
        const o = await this.#call(
          flows.capture,
          { idempotencyKey: key, providerRef, amount },
          t.ctx,
          deadline,
        );
        return this.#commit(rec, opKey, o, resumed, (cur, oc, now) => applyCapture(cur, oc, amount, now));
      }
      case 'void': {
        const o = await this.#call(flows.void, { idempotencyKey: key, providerRef }, t.ctx, deadline);
        return this.#commit(rec, opKey, o, resumed, applyVoid);
      }
      case 'refund': {
        const { amount, refundId } = op;
        const o = await this.#call(
          flows.refund,
          { idempotencyKey: key, providerRef, amount },
          t.ctx,
          deadline,
        );
        return this.#commit(rec, opKey, o, resumed, (cur, oc, now) => applyRefund(cur, oc, refundId, now));
      }
    }
  }

  async #commit<T>(
    rec: PaymentRecord,
    opKey: string,
    o: CallResult<T>,
    resumed: boolean,
    apply: (cur: PaymentRecord, o: Outcome<T>, now: Instant) => { payment: Payment; done: boolean },
  ): Promise<R<PaymentRecord>> {
    if (o === DEFERRED) return ok(rec);
    // A "not executed" answer to a RESUMED operation proves nothing: an earlier send may have executed.
    const outcome: Outcome<T> =
      resumed && o.kind === 'retryable' ? { kind: 'ambiguous', message: `resumed: ${o.message}` } : o;
    const committed = await this.#change(rec.payment.id, (cur, now) => {
      const op = cur.operations[opKey];
      if (op === undefined || op.done) return ok(cur);
      const { payment, done } = apply(cur, outcome, now);
      return ok({ ...cur, payment, operations: { ...cur.operations, [opKey]: { ...op, done } } });
    });
    if (!committed.ok) return committed;
    return isRefusal(outcome) ? err({ kind: 'provider_refused', outcome }) : committed;
  }

  // ---- webhooks ---------------------------------------------------------------------------------

  async applyEvent(event: CanonicalEvent): Promise<R<EventResult>> {
    const ref = event.payment?.providerRef ?? event.refund?.providerPaymentRef ?? event.resyncRef;
    if (ref === null) return ok('ignored');
    const id = await this.#d.store.findByProviderRef(event.provider, ref);
    if (id === null) return err({ kind: 'not_found' });
    const key = `${event.provider}:${event.providerEventId}`;
    if (event.resyncRef !== null) {
      const rec = await this.#d.store.get(id);
      if (rec === null) return err({ kind: 'not_found' });
      if (rec.seenEvents.includes(key)) return ok('duplicate');
      const synced = await this.reconcile(id);
      if (!synced.ok) return synced;
      const marked = await this.#change(id, (cur) => ok(remember(cur, key)));
      return marked.ok ? ok('applied') : marked;
    }
    const box: { result: EventResult } = { result: 'ignored' };
    const changed = await this.#change(id, (cur, now) => {
      if (cur.seenEvents.includes(key)) {
        box.result = 'duplicate';
        return ok(cur);
      }
      const next = applyEventTo(cur, event, now);
      if (next === cur) return ok(cur); // ignored: nothing to write, a redelivery is ignored again
      box.result = 'applied';
      return ok(remember(next, key));
    });
    return changed.ok ? ok(box.result) : changed;
  }

  // ---- recovery ---------------------------------------------------------------------------------

  /** The payment's alarm: if its follow-up is due, reconcile, then push the follow-up out (backoff, review). */
  async wake(id: PaymentId): Promise<R<Payment>> {
    const rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const due = rec.followUp;
    if (due === null || due.at > this.#now()) return ok(rec.payment);
    const reconciled = await this.reconcile(id);
    const bumped = await this.#change(id, (cur, now) =>
      ok(afterWake(cur, due, now, this.#d.recovery, this.#d.random.next())),
    );
    if (!bumped.ok) return bumped;
    return reconciled.ok ? ok(bumped.value.payment) : reconciled;
  }

  /** Resolve everything uncertain by asking the provider. Safe to run any number of times, at any point. */
  async reconcile(id: PaymentId): Promise<R<Payment>> {
    const deadline = this.#deadline(this.#now());
    const rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const p = rec.payment;
    if (p.providerRef === null && (p.status === 'created' || p.status === 'unknown')) {
      const resumed = await this.#resumeAuthorize(rec, deadline);
      return resumed.ok ? ok(resumed.value.payment) : resumed;
    }
    if (p.provider === null) return ok(p);
    const t = await this.#target(p.tenantId, p.provider);
    if (!t.ok) return t;
    // 1. Operations whose outcome we never learned: resend with the same key (inside the window).
    await Promise.all(
      Object.keys(rec.operations)
        .filter((opKey) => rec.operations[opKey]?.done === false)
        .map((opKey) =>
          this.#single(`${id}:${opKey}`, () => this.#send(rec, opKey, t.value, deadline, true)),
        ),
    );
    // 2. The provider's view of the payment, then of each refund it accepted but hasn't finished.
    const synced = await this.#sync(id, t.value, deadline);
    if (!synced.ok) return synced;
    const final = await this.#syncRefunds(synced.value, t.value, deadline);
    return final.ok ? ok(final.value.payment) : final;
  }

  async #resumeAuthorize(rec: PaymentRecord, deadline: Instant): Promise<R<PaymentRecord>> {
    const id = rec.payment.id;
    const key = `${id}:auth`;
    const inflight = this.#inflight.get(key);
    if (inflight !== undefined) return inflight; // the request that started it is still running
    const attempt = rec.attempt;
    if (attempt === null) {
      // Nothing was sent since the last failover: carry on routing.
      const next = await this.#nextRoute(rec);
      const moved = await this.#change(id, (cur, now) => {
        if (cur.attempt !== null || cur.payment.status !== 'created') return ok(cur);
        return next === null ? this.#fail(cur, now) : this.#pin(cur, next.provider, now);
      });
      if (!moved.ok || next === null || moved.value.attempt?.provider !== next.provider) return moved;
      return this.#single(key, () => this.#route(moved.value, next.target, deadline));
    }
    const t = await this.#target(rec.payment.tenantId, attempt.provider);
    if (!t.ok) return t;
    if (this.#now() - attempt.createdAt > t.value.connector.capabilities.idempotencyWindowMs) {
      return this.#flag(
        id,
        "authorization attempt outlived the provider's idempotency window; replaying could charge twice",
      );
    }
    // An attempt found by recovery may have reached the provider before a crash. From here on it is
    // ambiguous, so a later "not executed" answer can't unpin it (no failover after ambiguity).
    const marked = await this.#change(id, (cur, now) => {
      if (cur.payment.status !== 'created' || cur.attempt?.id !== attempt.id) return ok(cur);
      const unknown = markUnknown(cur.payment, now);
      return unknown.ok ? ok({ ...cur, payment: unknown.value }) : fromPayment(unknown);
    });
    if (!marked.ok) return marked;
    return this.#single(key, () => this.#route(marked.value, t.value, deadline));
  }

  async #sync(id: PaymentId, t: Target, deadline: Instant): Promise<R<PaymentRecord>> {
    const rec = await this.#d.store.get(id);
    if (rec === null) return err({ kind: 'not_found' });
    const ref = rec.payment.providerRef;
    if (ref === null || isTerminal(rec.payment.status)) return ok(rec);
    const o = await this.#call(t.connector.flows.sync, { providerRef: ref }, t.ctx, deadline);
    return this.#change(id, (cur, now) => (o === DEFERRED ? ok(cur) : ok(applySync(cur, o, now))));
  }

  async #syncRefunds(rec: PaymentRecord, t: Target, deadline: Instant): Promise<R<PaymentRecord>> {
    const paymentRef = rec.payment.providerRef;
    if (paymentRef === null) return ok(rec);
    const open = rec.payment.refunds.filter((r) => r.status === 'pending' && r.providerRefundRef !== null);
    if (open.length === 0) return ok(rec);
    const results = await Promise.all(
      open.map(async (r) => ({
        id: r.id,
        o: await this.#call(
          t.connector.flows.refundSync,
          {
            providerRefundRef: r.providerRefundRef ?? '',
            providerPaymentRef: paymentRef,
            currency: r.refundAmount.currency,
          },
          t.ctx,
          deadline,
        ),
      })),
    );
    return this.#change(rec.payment.id, (cur, now) => {
      let payment = cur.payment;
      for (const { id, o } of results) {
        if (o === DEFERRED || o.kind !== 'success' || o.value.status === 'pending') continue;
        payment = settleRefund(payment, id, o.value.status, null, now);
      }
      return ok(payment === cur.payment ? cur : { ...cur, payment });
    });
  }

  #flag(id: PaymentId, reason: string): Promise<R<PaymentRecord>> {
    return this.#change(id, (cur, now) =>
      ok(cur.review === null ? { ...cur, review: { since: now, reason } } : cur),
    );
  }

  // ---- plumbing -------------------------------------------------------------------------------------

  /**
   * The ONLY way to write: atomic read-modify-write of the current record. Recomputes the follow-up in
   * the same write, and reports a newly flagged review once the write is durable.
   */
  async #change(
    id: PaymentId,
    fn: (cur: PaymentRecord, now: Instant) => R<PaymentRecord>,
  ): Promise<R<PaymentRecord>> {
    const now = this.#now();
    const box: { error: OrchestratorError | null; flagged: string | null } = { error: null, flagged: null };
    const stored = await this.#d.store.update(id, (cur) => {
      const r = fn(cur, now);
      if (!r.ok) {
        box.error = r.error;
        return cur;
      }
      if (r.value === cur) return cur;
      const next = this.#finalize(r.value, now);
      if (cur.review === null && next.review !== null) box.flagged = next.review.reason;
      return next;
    });
    if (box.error !== null) return err(box.error);
    if (stored === null) return err({ kind: 'not_found' });
    if (box.flagged !== null) this.#d.observer.reviewNeeded(id, box.flagged);
    return ok(stored);
  }

  #finalize(rec: PaymentRecord, now: Instant): PaymentRecord {
    const provider = rec.payment.provider;
    const caps = provider === null ? null : (this.#connector(provider)?.capabilities ?? null);
    const followUp = followUpFor(
      rec,
      now,
      this.#d.recovery,
      caps?.authorizationWindowMs ?? null,
      this.#d.random.next(),
    );
    return { ...rec, followUp, review: followUp === null ? null : rec.review };
  }

  #single(key: string, run: () => Promise<R<PaymentRecord>>): Promise<R<PaymentRecord>> {
    const existing = this.#inflight.get(key);
    if (existing !== undefined) return existing;
    const running = run().finally(() => this.#inflight.delete(key));
    this.#inflight.set(key, running);
    return running;
  }

  #connector(id: ProviderId): Connector | null {
    return this.#d.connectors.find((c) => c.id === id) ?? null;
  }

  async #target(tenant: TenantId, provider: ProviderId): Promise<R<Target>> {
    const connector = this.#connector(provider);
    const ctx = connector === null ? null : await this.#d.accounts.resolve(tenant, provider);
    return connector === null || ctx === null
      ? err({ kind: 'not_configured', provider })
      : ok({ connector, ctx });
  }

  #now(): Instant {
    return this.#d.clock.now();
  }

  #deadline(now: Instant): Instant {
    return later(now, this.#d.limits.budgetMs);
  }

  #remaining(deadline: Instant): number {
    return deadline - this.#now();
  }

  /** One provider call, plus at most one quick retry with the same key, inside the request deadline. */
  async #call<In, Out>(
    flow: FlowSpec<In, Out>,
    input: In,
    ctx: ConnectorContext,
    deadline: Instant,
  ): Promise<CallResult<Out>> {
    const first = await this.#try(flow, input, ctx, deadline);
    const { retry, random, limits } = this.#d;
    if (first === DEFERRED || !allowsRetry(first) || retry.maxAttempts === 1) return first;
    const hinted = first.kind === 'retryable' ? first.retryAfterMs : null;
    const delay = hinted ?? Math.round(retry.baseDelayMs * (0.5 + random.next() / 2));
    if (this.#remaining(deadline) - delay < limits.minCallMs) return first; // no time: the alarm retries
    await retry.sleep(delay);
    const second = await this.#try(flow, input, ctx, deadline);
    if (second === DEFERRED) return first;
    // An ambiguous try taints the result: a later "not executed" can't prove the first didn't execute.
    return first.kind === 'ambiguous' && allowsFailover(second)
      ? { kind: 'ambiguous', message: `earlier try ambiguous; last: ${second.kind}` }
      : second;
  }

  #try<In, Out>(
    flow: FlowSpec<In, Out>,
    input: In,
    ctx: ConnectorContext,
    deadline: Instant,
  ): Promise<CallResult<Out>> {
    const remaining = this.#remaining(deadline);
    if (remaining < this.#d.limits.minCallMs) return Promise.resolve(DEFERRED);
    return runFlow(flow, input, ctx, this.#d.transport, Math.min(this.#d.limits.callTimeoutMs, remaining));
  }
}

// ---- pure outcome application --------------------------------------------------------------------

function withOp(rec: PaymentRecord, opKey: string, op: OperationRecord): PaymentRecord {
  return { ...rec, operations: { ...rec.operations, [opKey]: op } };
}

function remember(rec: PaymentRecord, key: string): PaymentRecord {
  return { ...rec, seenEvents: [...rec.seenEvents, key].slice(-SEEN_EVENTS_KEPT) };
}

function unwrapOr<T>(r: Result<T, unknown>, fallback: T): T {
  return r.ok ? r.value : fallback;
}

function isRefusal(o: Outcome<unknown>): boolean {
  return o.kind === 'declined' || o.kind === 'rejected' || o.kind === 'retryable';
}

function applyAuthorize(rec: PaymentRecord, o: Outcome<ProviderSnapshot>, now: Instant): R<PaymentRecord> {
  const p = rec.payment;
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
      // An earlier try for this payment may have executed: never fail over from `unknown`.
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

function applyCapture(
  rec: PaymentRecord,
  o: Outcome<ProviderSnapshot>,
  amount: Money,
  now: Instant,
): { payment: Payment; done: boolean } {
  const p = rec.payment;
  switch (o.kind) {
    case 'success': {
      // Prefer the provider's absolute numbers: a webhook may already have recorded this capture.
      const s = applySnapshot(p, o.value, now);
      if (s.kind === 'applied') return { payment: s.payment, done: true };
      if (o.value.captured !== null) return { payment: p, done: true };
      return { payment: unwrapOr(recordCapture(p, amount, now), p), done: true };
    }
    case 'pending':
    case 'action_required':
      return { payment: unwrapOr(markCapturePending(p, now), p), done: true };
    case 'ambiguous':
      return { payment: unwrapOr(markCapturePending(p, now), p), done: false };
    case 'declined':
    case 'rejected':
    case 'retryable':
      return {
        payment: p.status === 'capture_pending' ? unwrapOr(captureDeclined(p, now), p) : p,
        done: true,
      };
  }
}

function applyVoid(
  rec: PaymentRecord,
  o: Outcome<ProviderSnapshot>,
  now: Instant,
): { payment: Payment; done: boolean } {
  const p = rec.payment;
  switch (o.kind) {
    case 'success': {
      const s = applySnapshot(p, o.value, now);
      return { payment: s.kind === 'applied' ? s.payment : unwrapOr(markVoided(p, now), p), done: true };
    }
    case 'pending':
    case 'action_required':
      return { payment: unwrapOr(markVoidPending(p, now), p), done: true };
    case 'ambiguous':
      return { payment: unwrapOr(markVoidPending(p, now), p), done: false };
    case 'declined':
    case 'rejected':
    case 'retryable':
      return { payment: p.status === 'void_pending' ? unwrapOr(voidDeclined(p, now), p) : p, done: true };
  }
}

function applyRefund(
  rec: PaymentRecord,
  o: Outcome<RefundSnapshot>,
  refundId: RefundId,
  now: Instant,
): { payment: Payment; done: boolean } {
  const p = rec.payment;
  switch (o.kind) {
    case 'success':
    case 'pending':
    case 'action_required':
      return {
        payment: settleRefund(p, refundId, o.value.status, o.value.providerRefundRef, now),
        done: true,
      };
    case 'ambiguous':
      return { payment: p, done: false };
    case 'declined':
    case 'rejected':
    case 'retryable':
      return { payment: settleRefund(p, refundId, 'failed', null, now), done: true };
  }
}

/** Move a pending refund forward (pending -> succeeded | failed); a final refund never changes. */
function settleRefund(
  p: Payment,
  id: RefundId,
  status: RefundSnapshot['status'],
  providerRefundRef: string | null,
  now: Instant,
): Payment {
  const refund = p.refunds.find((r) => r.id === id);
  if (refund?.status !== 'pending') return p;
  const ref = providerRefundRef ?? refund.providerRefundRef;
  if (status === 'pending' && ref === refund.providerRefundRef) return p;
  return unwrapOr(upsertRefund(p, { ...refund, status, providerRefundRef: ref }, now), p);
}

function applySync(rec: PaymentRecord, o: Outcome<ProviderSnapshot>, now: Instant): PaymentRecord {
  const p = rec.payment;
  switch (o.kind) {
    case 'success':
    case 'pending':
    case 'action_required': {
      const applied = applySnapshot(p, o.value, now);
      return applied.kind === 'applied' ? { ...rec, payment: applied.payment } : rec;
    }
    case 'declined': {
      if (p.status !== 'unknown' && p.status !== 'requires_action') return rec;
      const d = markDeclined(p, o.reason, now);
      return d.ok ? { ...rec, payment: d.value } : rec;
    }
    case 'rejected':
    case 'retryable':
    case 'ambiguous':
      return rec;
  }
}

function applyEventTo(rec: PaymentRecord, event: CanonicalEvent, now: Instant): PaymentRecord {
  if (event.payment !== null) {
    const applied = applySnapshot(rec.payment, event.payment, now);
    return applied.kind === 'applied' ? { ...rec, payment: applied.payment } : rec;
  }
  if (event.refund !== null) {
    const s = event.refund;
    const refund = rec.payment.refunds.find((r) => r.providerRefundRef === s.providerRefundRef);
    if (refund === undefined || s.status === 'pending') return rec;
    const payment = settleRefund(rec.payment, refund.id, s.status, null, now);
    return payment === rec.payment ? rec : { ...rec, payment };
  }
  return rec;
}
