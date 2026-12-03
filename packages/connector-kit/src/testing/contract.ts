import { describe, expect, it } from 'vitest';
import {
  instant,
  money,
  parseAttemptId,
  parseCurrency,
  parsePaymentId,
  type DeclineReason,
  type Instant,
  type Outcome,
  type PaymentStatus,
  type SecretValue,
} from '@payment/core';
import { runTestFlow as runFlow } from './run.ts';
import type { AuthorizeInput, Connector, ConnectorContext, HttpResponse, InboundWebhook } from '../types.ts';
import { ReplayTransport } from './replay-transport.ts';

/**
 * Recorded provider responses for each contract scenario. Take them from the provider's docs or a
 * sandbox run, and cite the source in the connector's fixtures file.
 */
export interface ContractFixtures {
  readonly connector: Connector;
  readonly ctx: ConnectorContext;
  readonly authorize: {
    /** Manual capture, approved. */
    readonly approved: HttpResponse;
    readonly declined: { readonly response: HttpResponse; readonly reason: DeclineReason };
    /** 3DS / customer action, if the provider can signal it server-side. */
    readonly actionRequired: HttpResponse | null;
    readonly unauthorized: HttpResponse;
    readonly rateLimited: HttpResponse;
    readonly serverError: HttpResponse;
  };
  readonly capture: { readonly approved: HttpResponse; readonly expectStatus: PaymentStatus };
  readonly void: { readonly approved: HttpResponse; readonly expectStatus: PaymentStatus };
  readonly refund: { readonly approved: HttpResponse };
  readonly sync: { readonly captured: HttpResponse };
  readonly webhook: {
    readonly secret: SecretValue;
    readonly now: Instant;
    readonly valid: InboundWebhook;
    readonly expectEventId: string;
    readonly expectStatus: PaymentStatus | null;
  };
}

const unwrap = <T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T => {
  if (!r.ok) throw new Error(`fixture setup failed: ${JSON.stringify(r.error)}`);
  return r.value;
};

export function sampleAuthorizeInput(token = 'tok_test'): AuthorizeInput {
  return {
    attemptId: unwrap(parseAttemptId('0193f2a8-7c1e-7a10-9f00-5c1d2b3a4e5f')),
    paymentId: unwrap(parsePaymentId('pay_contract_1')),
    amount: unwrap(money(1050n, unwrap(parseCurrency('USD')))),
    captureMode: 'manual',
    token,
    merchantReference: 'order-42',
    returnUrl: 'https://merchant.example/return',
  };
}

const kinds = (o: Outcome<unknown>): string => o.kind;

/**
 * The definition of done for a connector: the same canonical expectations for every provider.
 * Usage (in packages/connectors/test/<id>.contract.test.ts): `runConnectorContract(fixtures)`.
 */
export function runConnectorContract(f: ContractFixtures): void {
  const { connector: c, ctx } = f;
  const input = sampleAuthorizeInput();
  const secretValues = Object.values(ctx.secrets).map((s) => s.reveal());

  describe(`connector contract: ${c.id}`, () => {
    describe('authorize', () => {
      it('sends the attempt id as the idempotency key, to the configured base URL', async () => {
        const t = new ReplayTransport().reply(f.authorize.approved);
        await runFlow(c.flows.authorize, input, ctx, t);
        const req = t.requests[0];
        expect(req?.url.startsWith(ctx.baseUrl)).toBe(true);
        const carriesKey =
          Object.values(req?.headers ?? {}).includes(input.attemptId) ||
          (req?.body ?? '').includes(input.attemptId);
        expect(carriesKey, 'idempotency key must be in a header or the body').toBe(true);
      });

      it('maps an approved manual-capture authorisation to authorized', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply(f.authorize.approved),
        );
        expect(kinds(o)).toBe('success');
        if (o.kind === 'success') {
          expect(o.value.status).toBe('authorized');
          expect(o.value.providerRef.length).toBeGreaterThan(0);
        }
      });

      it('maps a decline to the canonical reason', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply(f.authorize.declined.response),
        );
        expect(o).toMatchObject({ kind: 'declined', reason: f.authorize.declined.reason });
      });

      if (f.authorize.actionRequired) {
        const response = f.authorize.actionRequired;
        it('maps a customer-action response to action_required', async () => {
          const o = await runFlow(c.flows.authorize, input, ctx, new ReplayTransport().reply(response));
          expect(kinds(o)).toBe('action_required');
        });
      }

      it('401 is a rejected authentication (safe to fail over)', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply(f.authorize.unauthorized),
        );
        expect(o).toMatchObject({ kind: 'rejected', type: 'authentication' });
      });

      it('429 is retryable and rate limited', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply(f.authorize.rateLimited),
        );
        expect(o).toMatchObject({ kind: 'retryable', rateLimited: true });
      });

      it('5xx is ambiguous (never fail over)', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply(f.authorize.serverError),
        );
        expect(kinds(o)).toBe('ambiguous');
      });

      it('a timeout is ambiguous; a request never sent is retryable', async () => {
        expect(
          kinds(await runFlow(c.flows.authorize, input, ctx, new ReplayTransport().fail('no_response'))),
        ).toBe('ambiguous');
        expect(
          kinds(await runFlow(c.flows.authorize, input, ctx, new ReplayTransport().fail('not_sent'))),
        ).toBe('retryable');
      });

      it('a garbled 2xx body is ambiguous, not a failure', async () => {
        const o = await runFlow(
          c.flows.authorize,
          input,
          ctx,
          new ReplayTransport().reply({ status: 200, headers: {}, body: '<html>' }),
        );
        expect(kinds(o)).toBe('ambiguous');
      });

      it('never leaks a secret into an outcome', async () => {
        const responses = [f.authorize.approved, f.authorize.unauthorized, f.authorize.serverError];
        const outcomes = await Promise.all(
          responses.map((r) => runFlow(c.flows.authorize, input, ctx, new ReplayTransport().reply(r))),
        );
        for (const o of outcomes) {
          const text = JSON.stringify(o, (_k, v: unknown) => (typeof v === 'bigint' ? v.toString() : v));
          for (const s of secretValues) expect(text.includes(s)).toBe(false);
        }
      });

      it('refuses to build without its secrets', () => {
        const r = c.flows.authorize.build(input, { ...ctx, secrets: {} });
        expect(r.ok).toBe(false);
      });
    });

    describe('post-authorisation', () => {
      const providerRef = 'ref_contract';
      const amount = input.amount;

      it('capture', async () => {
        const t = new ReplayTransport().reply(f.capture.approved);
        const o = await runFlow(
          c.flows.capture,
          { idempotencyKey: 'cap-key-1', providerRef, amount },
          ctx,
          t,
        );
        expect(['success', 'pending']).toContain(o.kind);
        if (o.kind === 'success' || o.kind === 'pending') expect(o.value.status).toBe(f.capture.expectStatus);
        expect(t.requests[0]?.url).toContain(providerRef);
      });

      it('void', async () => {
        const o = await runFlow(
          c.flows.void,
          { idempotencyKey: 'void-key-1', providerRef },
          ctx,
          new ReplayTransport().reply(f.void.approved),
        );
        expect(['success', 'pending']).toContain(o.kind);
        if (o.kind === 'success' || o.kind === 'pending') expect(o.value.status).toBe(f.void.expectStatus);
      });

      it('refund', async () => {
        const t = new ReplayTransport().reply(f.refund.approved);
        const o = await runFlow(
          c.flows.refund,
          { idempotencyKey: 'refund-key-1', providerRef, amount },
          ctx,
          t,
        );
        expect(['success', 'pending']).toContain(o.kind);
        if (o.kind === 'success' || o.kind === 'pending') {
          expect(['pending', 'succeeded']).toContain(o.value.status);
          expect(o.value.refundAmount.minor).toBe(amount.minor);
        }
        const req = t.requests[0];
        const carriesKey =
          Object.values(req?.headers ?? {}).includes('refund-key-1') ||
          (req?.body ?? '').includes('refund-key-1');
        expect(carriesKey, 'refund idempotency key must be sent').toBe(true);
      });

      it('sync reads current provider state', async () => {
        const o = await runFlow(
          c.flows.sync,
          { providerRef },
          ctx,
          new ReplayTransport().reply(f.sync.captured),
        );
        expect(o.kind).toBe('success');
        if (o.kind === 'success') expect(o.value.status).toBe('captured');
      });
    });

    describe('webhooks', () => {
      const w = f.webhook;

      it('accepts a correctly signed event and maps it to canonical state', async () => {
        const r = await c.webhooks.verify(w.valid, [w.secret], w.now);
        expect(r.ok).toBe(true);
        if (r.ok) {
          expect(r.value.providerEventId).toBe(w.expectEventId);
          expect(r.value.provider).toBe(c.id);
          if (w.expectStatus !== null) expect(r.value.payment?.status).toBe(w.expectStatus);
        }
      });

      it('rejects a tampered body', async () => {
        const tampered = {
          ...w.valid,
          rawBody: w.valid.rawBody.replace(/\d/, (d) => String((Number(d) + 1) % 10)),
        };
        const r = await c.webhooks.verify(tampered, [w.secret], w.now);
        expect(r.ok).toBe(false);
      });

      it('rejects a missing signature', async () => {
        const r = await c.webhooks.verify({ ...w.valid, headers: {} }, [w.secret], w.now);
        expect(r).toMatchObject({ ok: false });
      });

      it('accepts any of several active secrets (rotation, ADR 0003)', async () => {
        const { SecretValue } = await import('@payment/core');
        const r = await c.webhooks.verify(w.valid, [new SecretValue('old-rotated-secret'), w.secret], w.now);
        expect(r.ok).toBe(true);
      });

      it('rejects every secret being wrong', async () => {
        const { SecretValue } = await import('@payment/core');
        const r = await c.webhooks.verify(w.valid, [new SecretValue('wrong')], w.now);
        expect(r).toMatchObject({ ok: false });
      });
    });
  });
}

export const NOW_FOR_FIXTURES: Instant = unwrap(instant(1_764_547_200_000));
