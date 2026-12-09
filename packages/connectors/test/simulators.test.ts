import { describe, expect, it } from 'vitest';
import { money, parseCurrency, SecretValue } from '@payment/core';
import { sampleAuthorizeInput, runTestFlow } from '@payment/connector-kit/testing';
import type { AuthorizeInput, ConnectorContext } from '@payment/connector-kit';
import {
  CheckoutSimulator,
  connectorById,
  createSimulators,
  SquareSimulator,
  StripeSimulator,
  type ProviderSimulator,
} from '@payment/connectors';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

const USD = must(parseCurrency('USD'));
const usd = (minor: bigint) => must(money(minor, USD));
const sim = new SecretValue('sim');

/** The same scenarios for every simulator; only the token spelling and context differ. */
interface Case {
  readonly id: string;
  readonly ctx: ConnectorContext;
  readonly make: () => ProviderSimulator & { ledger(): { captured: bigint; refunded: bigint } };
  readonly tokens: { approve: string; decline: string; action: string; timeout: string; unreachable: string };
  /** Square captures in full only. */
  readonly partialCapture: boolean;
  /** Stripe closes a partially captured intent (`succeeded`, remainder released); Checkout.com keeps it open. */
  readonly afterPartialCapture: 'captured' | 'partially_captured';
  /** Checkout.com answers capture/void/refund with 202 + action id; the result shows on the next sync. */
  readonly async: boolean;
  /** Square signals SCA as a decline (the client SDK verifies), not as a server-side action. */
  readonly actionKind: 'action_required' | 'declined';
}

const CASES: readonly Case[] = [
  {
    id: 'stripe',
    ctx: { baseUrl: 'https://api.stripe.sim', secrets: { secretKey: sim }, settings: {} },
    make: () => new StripeSimulator(),
    tokens: {
      approve: 'pm_card_visa',
      decline: 'pm_card_chargeDeclinedInsufficientFunds',
      action: 'pm_card_authenticationRequired',
      timeout: 'pm_sim_timeout_after_processing',
      unreachable: 'pm_sim_unreachable',
    },
    partialCapture: true,
    afterPartialCapture: 'captured',
    async: false,
    actionKind: 'action_required',
  },
  {
    id: 'checkout',
    ctx: {
      baseUrl: 'https://api.checkout.sim',
      secrets: { secretKey: sim },
      settings: { processingChannelId: 'pc_sim' },
    },
    make: () => new CheckoutSimulator(),
    tokens: {
      approve: 'tok_sim_approve',
      decline: 'tok_sim_decline',
      action: 'tok_sim_3ds',
      timeout: 'tok_sim_timeout_after_processing',
      unreachable: 'tok_sim_unreachable',
    },
    partialCapture: true,
    afterPartialCapture: 'partially_captured',
    async: true,
    actionKind: 'action_required',
  },
  {
    id: 'square',
    ctx: {
      baseUrl: 'https://connect.square.sim',
      secrets: { accessToken: sim },
      settings: { locationId: 'L_sim' },
    },
    make: () => new SquareSimulator(),
    tokens: {
      approve: 'cnon:card-nonce-ok',
      decline: 'cnon:card-nonce-declined',
      action: 'cnon:card-nonce-requires-verification',
      timeout: 'cnon:sim_timeout_after_processing',
      unreachable: 'cnon:sim_unreachable',
    },
    partialCapture: false,
    afterPartialCapture: 'captured',
    async: false,
    actionKind: 'declined',
  },
];

describe.each(CASES)('$id simulator through its connector', (c) => {
  const connector = connectorById(c.id);
  if (connector === null) throw new Error(`${c.id} not registered`);
  const { flows } = connector;
  const input = (token: string): AuthorizeInput => sampleAuthorizeInput(token);

  it('authorizes, captures, refunds, and the sync shows the provider-side truth', async () => {
    const t = c.make();
    const auth = await runTestFlow(flows.authorize, input(c.tokens.approve), c.ctx, t);
    expect(auth).toMatchObject({ kind: 'success', value: { status: 'authorized' } });
    if (auth.kind !== 'success') return;
    const ref = auth.value.providerRef;

    const captureAmount = c.partialCapture ? usd(800n) : usd(1050n);
    const cap = await runTestFlow(
      flows.capture,
      { idempotencyKey: 'cap-1', providerRef: ref, amount: captureAmount },
      c.ctx,
      t,
    );
    expect(cap.kind).toBe(c.async ? 'pending' : 'success');
    const synced = await runTestFlow(flows.sync, { providerRef: ref }, c.ctx, t);
    expect(synced).toMatchObject({
      kind: 'success',
      value: { status: c.afterPartialCapture, captured: captureAmount },
    });

    const refund = await runTestFlow(
      flows.refund,
      { idempotencyKey: 're-1', providerRef: ref, amount: usd(300n) },
      c.ctx,
      t,
    );
    expect(refund.kind).toBe(c.async ? 'pending' : 'success');
    if (refund.kind !== 'success' && refund.kind !== 'pending') return;
    const refundSync = await runTestFlow(
      flows.refundSync,
      {
        providerRefundRef: refund.value.providerRefundRef,
        providerPaymentRef: ref,
        currency: USD,
      },
      c.ctx,
      t,
    );
    expect(refundSync).toMatchObject({
      kind: 'success',
      value: { status: 'succeeded', refundAmount: usd(300n) },
    });
    expect(t.ledger()).toMatchObject({ captured: captureAmount.minor, refunded: 300n });
  });

  it('voids an authorization', async () => {
    const t = c.make();
    const auth = await runTestFlow(flows.authorize, input(c.tokens.approve), c.ctx, t);
    if (auth.kind !== 'success') throw new Error(auth.kind);
    await runTestFlow(flows.void, { idempotencyKey: 'v-1', providerRef: auth.value.providerRef }, c.ctx, t);
    const synced = await runTestFlow(flows.sync, { providerRef: auth.value.providerRef }, c.ctx, t);
    expect(synced).toMatchObject({ kind: 'success', value: { status: 'voided' } });
  });

  it('declines with insufficient funds', async () => {
    const out = await runTestFlow(flows.authorize, input(c.tokens.decline), c.ctx, c.make());
    expect(out).toMatchObject({ kind: 'declined', reason: 'insufficient_funds' });
  });

  it('asks for customer action (3DS / SCA)', async () => {
    const out = await runTestFlow(flows.authorize, input(c.tokens.action), c.ctx, c.make());
    expect(out.kind).toBe(c.actionKind);
  });

  it('a lost response is ambiguous, and a same-key retry replays the original result', async () => {
    const t = c.make();
    const first = await runTestFlow(flows.authorize, input(c.tokens.timeout), c.ctx, t);
    expect(first.kind).toBe('ambiguous');
    const retry = await runTestFlow(flows.authorize, input(c.tokens.timeout), c.ctx, t);
    expect(retry).toMatchObject({ kind: 'success', value: { status: 'authorized' } });
  });

  it('an unreachable provider never processes the request', async () => {
    const t = c.make();
    const out = await runTestFlow(flows.authorize, input(c.tokens.unreachable), c.ctx, t);
    expect(out.kind).not.toBe('ambiguous');
    expect(out.kind).not.toBe('success');
    expect(t.ledger()).toMatchObject({ captured: 0n, refunded: 0n });
  });

  it('refuses an idempotency key reused with a different body', async () => {
    const t = c.make();
    await runTestFlow(flows.authorize, input(c.tokens.approve), c.ctx, t);
    const reuse = await runTestFlow(flows.authorize, input(c.tokens.decline), c.ctx, t);
    expect(reuse.kind).toBe('rejected');
  });
});

describe('createSimulators', () => {
  it('has a simulator for every connector, at the host its demo base URL names', () => {
    const hosts = [...createSimulators().keys()].sort();
    expect(hosts).toEqual(CASES.map((c) => new URL(c.ctx.baseUrl).hostname).sort());
  });
});
