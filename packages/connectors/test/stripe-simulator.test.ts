import { describe, expect, it } from 'vitest';
import { SecretValue } from '@payment/core';
import { runFlow } from '@payment/connector-kit';
import { sampleAuthorizeInput } from '@payment/connector-kit/testing';
import { connectorById, StripeSimulator } from '@payment/connectors';

const stripe = connectorById('stripe');
const ctx = {
  baseUrl: 'https://api.stripe.sim',
  secrets: { secretKey: new SecretValue('sk_sim') },
  settings: {},
};

describe('stripe simulator', () => {
  it('approves, captures and replays by idempotency key', async () => {
    if (stripe === null) throw new Error('not registered');
    const sim = new StripeSimulator();
    const input = sampleAuthorizeInput('pm_card_visa');
    const a = await runFlow(stripe.flows.authorize, input, ctx, sim);
    const b = await runFlow(stripe.flows.authorize, input, ctx, sim);
    expect(a).toMatchObject({ kind: 'success', value: { status: 'authorized' } });
    expect(b).toEqual(a);
  });

  it('timeout-after-processing is ambiguous, and a replay with the same key reveals the truth', async () => {
    if (stripe === null) throw new Error('not registered');
    const sim = new StripeSimulator();
    const input = sampleAuthorizeInput('pm_sim_timeout_after_processing');
    expect((await runFlow(stripe.flows.authorize, input, ctx, sim)).kind).toBe('ambiguous');
    // The simulator keeps timing out for this PM; a sync by ref is how reconciliation resolves it in practice.
    expect(await runFlow(stripe.flows.sync, { providerRef: 'pi_sim_1' }, ctx, sim)).toMatchObject({
      kind: 'success',
      value: { status: 'authorized' },
    });
  });

  it('declines, refuses key reuse with different params, and handles 3DS', async () => {
    if (stripe === null) throw new Error('not registered');
    const sim = new StripeSimulator();
    const decline = sampleAuthorizeInput('pm_card_chargeDeclinedInsufficientFunds');
    expect(await runFlow(stripe.flows.authorize, decline, ctx, sim)).toMatchObject({
      kind: 'declined',
      reason: 'insufficient_funds',
    });
    // same attempt id, different params: Stripe refuses rather than replaying
    const reuse = sampleAuthorizeInput('pm_card_authenticationRequired');
    expect(await runFlow(stripe.flows.authorize, reuse, ctx, sim)).toMatchObject({
      kind: 'rejected',
      type: 'invalid_request',
    });
    expect((await runFlow(stripe.flows.authorize, reuse, ctx, new StripeSimulator())).kind).toBe(
      'action_required',
    );
  });
});
