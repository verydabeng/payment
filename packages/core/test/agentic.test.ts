import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import {
  compare,
  evaluateAgentPayment,
  instant,
  money,
  parseTenantId,
  releaseMandate,
  reserveMandate,
  revokeMandate,
  type AgentPolicy,
  type Mandate,
  type MandateRequest,
} from '@payment/core';
import { unwrap, usd, USD, EUR, NOW } from './helpers.ts';

const TENANT = unwrap(parseTenantId('tenant_1'));
const later = (ms: number) => unwrap(instant(NOW + ms));

function mandate(over: Partial<Mandate> = {}): Mandate {
  return {
    id: 'mdt_1',
    tenantId: TENANT,
    agentId: 'agent_shop',
    consumerId: 'cons_1',
    protocol: 'acp',
    presence: 'not_present',
    maxAmount: usd(10_000n),
    usage: { kind: 'multi', maxUses: 10 },
    checkoutRef: null,
    cartHash: null,
    notBefore: NOW,
    expiresAt: later(3_600_000),
    reserved: usd(0n),
    uses: 0,
    status: 'active',
    ...over,
  };
}
const req = (minor: bigint, over: Partial<MandateRequest> = {}): MandateRequest => ({
  tenantId: TENANT,
  agentId: 'agent_shop',
  amount: usd(minor),
  checkoutRef: null,
  cartHash: null,
  ...over,
});
const policy: AgentPolicy = {
  enabled: true,
  suspendedAgents: new Set(),
  allowedCurrencies: new Set([USD]),
  perTransactionMax: usd(5_000n),
  humanNotPresentMax: usd(2_000n),
  dailyPerConsumer: usd(8_000n),
  dailyPerAgent: usd(1_000_000n),
};
const none = { consumer: usd(0n), agent: usd(0n) };

describe('mandate ledger', () => {
  it('a one-time mandate can be spent exactly once', () => {
    const m = unwrap(reserveMandate(mandate({ usage: { kind: 'one_time' } }), req(100n), NOW));
    expect(m.status).toBe('consumed');
    expect(reserveMandate(m, req(100n), NOW)).toEqual({ ok: false, error: 'mandate_consumed' });
  });

  it('a declined payment releases its reservation', () => {
    const m = unwrap(reserveMandate(mandate({ usage: { kind: 'one_time' } }), req(100n), NOW));
    expect(reserveMandate(releaseMandate(m, usd(100n)), req(100n), NOW).ok).toBe(true);
  });

  it.each<[string, Partial<Mandate>, MandateRequest, string]>([
    ['expired', { expiresAt: NOW }, req(1n), 'mandate_expired'],
    ['not yet valid', { notBefore: later(1) }, req(1n), 'mandate_not_yet_valid'],
    ['other merchant', {}, req(1n, { tenantId: unwrap(parseTenantId('tenant_2')) }), 'wrong_merchant'],
    ['other agent', {}, req(1n, { agentId: 'agent_evil' }), 'wrong_agent'],
    ['cart changed', { cartHash: 'abc' }, req(1n, { cartHash: 'abd' }), 'cart_mismatch'],
    ['currency', {}, { ...req(1n), amount: unwrap(money(1n, EUR)) }, 'currency_mismatch'],
    ['too much', {}, req(10_001n), 'exceeds_allowance'],
  ])('rejects: %s', (_name, m, r, error) => {
    expect(reserveMandate(mandate(m), r, NOW)).toEqual({ ok: false, error });
  });

  it('revocation is immediate', () => {
    expect(reserveMandate(revokeMandate(mandate()), req(1n), NOW)).toEqual({
      ok: false,
      error: 'mandate_revoked',
    });
  });

  it('property: no sequence of reserves and releases overspends the mandate', () => {
    const op = fc.oneof(
      fc.record({ kind: fc.constant('reserve' as const), minor: fc.bigInt({ min: 1n, max: 4_000n }) }),
      fc.record({ kind: fc.constant('release' as const) }),
    );
    fc.assert(
      fc.property(fc.array(op, { maxLength: 30 }), (ops) => {
        let m = mandate();
        const live: bigint[] = [];
        for (const o of ops) {
          if (o.kind === 'reserve') {
            const r = reserveMandate(m, req(o.minor), NOW);
            if (r.ok) {
              m = r.value;
              live.push(o.minor);
            }
          } else {
            const last = live.pop();
            if (last !== undefined) m = releaseMandate(m, usd(last));
          }
          expect(compare(m.reserved, m.maxAmount)).toBeLessThanOrEqual(0);
          expect(m.reserved.minor).toBe(live.reduce((a, b) => a + b, 0n));
        }
      }),
    );
  });
});

describe('agent policy', () => {
  it('allows a small intent-backed purchase', () => {
    expect(evaluateAgentPayment(policy, mandate(), req(1_500n), none, NOW)).toEqual({ kind: 'allow' });
  });

  it('steps up instead of rejecting when consent limits are exceeded', () => {
    expect(evaluateAgentPayment(policy, mandate(), req(6_000n), none, NOW)).toEqual({
      kind: 'step_up',
      reasons: ['over_transaction_limit', 'human_not_present_limit'],
    });
    const spent = { consumer: usd(7_000n), agent: usd(0n) };
    expect(evaluateAgentPayment(policy, mandate(), req(1_500n), spent, NOW)).toEqual({
      kind: 'step_up',
      reasons: ['consumer_daily_limit'],
    });
  });

  it('an approved cart (human present) satisfies the step-up', () => {
    const approved = mandate({ presence: 'present', cartHash: 'cart_1' });
    expect(evaluateAgentPayment(policy, approved, req(6_000n, { cartHash: 'cart_1' }), none, NOW)).toEqual({
      kind: 'allow',
    });
  });

  it('kill switches and abuse caps deny outright', () => {
    expect(evaluateAgentPayment({ ...policy, enabled: false }, mandate(), req(1n), none, NOW)).toMatchObject({
      reason: 'agentic_disabled',
    });
    expect(
      evaluateAgentPayment(
        { ...policy, suspendedAgents: new Set(['agent_shop']) },
        mandate(),
        req(1n),
        none,
        NOW,
      ),
    ).toMatchObject({ reason: 'agent_suspended' });
    expect(
      evaluateAgentPayment({ ...policy, dailyPerAgent: usd(100n) }, mandate(), req(101n), none, NOW),
    ).toMatchObject({ reason: 'agent_daily_limit' });
    expect(evaluateAgentPayment(policy, mandate({ expiresAt: NOW }), req(1n), none, NOW)).toMatchObject({
      kind: 'deny',
      reason: 'mandate_expired',
    });
  });
});
