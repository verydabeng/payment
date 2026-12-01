import type { Instant } from './ids.ts';
import { checkMandate, type Mandate, type MandateRejection, type MandateRequest } from './mandate.ts';
import { add, compare, type CurrencyCode, type Money, type MoneyError } from './money.ts';
import type { Result } from './result.ts';

/** A tenant's rules for agent-initiated payments (ADR 0004 §2 controls 3, 4, 6). */
export interface AgentPolicy {
  /** Kill switch: agentic payments off for the tenant. */
  readonly enabled: boolean;
  readonly suspendedAgents: ReadonlySet<string>;
  readonly allowedCurrencies: ReadonlySet<CurrencyCode> | 'any';
  /** Above this, the consumer must approve (step-up). */
  readonly perTransactionMax: Money;
  /** Lower cap when only an intent (no approved cart) backs the payment. */
  readonly humanNotPresentMax: Money;
  /** Rolling 24h spend per consumer; above it, step up. */
  readonly dailyPerConsumer: Money;
  /** Rolling 24h spend per agent across all consumers; above it, deny (abuse control, not consent). */
  readonly dailyPerAgent: Money;
}

/** Spend in the trailing 24h, supplied by the caller's ledger (keeps this function pure). */
export interface RecentSpend {
  readonly consumer: Money;
  readonly agent: Money;
}

export type StepUpReason = 'over_transaction_limit' | 'human_not_present_limit' | 'consumer_daily_limit';
export type DenyReason =
  'agentic_disabled' | 'agent_suspended' | 'currency_not_allowed' | 'agent_daily_limit' | MandateRejection;

export type PolicyDecision =
  | { readonly kind: 'allow' }
  /** Not a rejection: the consumer approves (human-present cart mandate or 3DS), then the agent retries. */
  | { readonly kind: 'step_up'; readonly reasons: readonly StepUpReason[] }
  | { readonly kind: 'deny'; readonly reason: DenyReason };

const over = (total: Result<Money, MoneyError>, limit: Money): boolean =>
  total.ok && compare(total.value, limit) > 0;

/**
 * Decide an agent payment. Order: kill switches, mandate validity, abuse caps (deny), then consent
 * limits (step up). A step-up is satisfied by a human-present mandate for that exact cart.
 */
export function evaluateAgentPayment(
  policy: AgentPolicy,
  mandate: Mandate,
  req: MandateRequest,
  spent: RecentSpend,
  now: Instant,
): PolicyDecision {
  if (!policy.enabled) return { kind: 'deny', reason: 'agentic_disabled' };
  if (policy.suspendedAgents.has(req.agentId)) return { kind: 'deny', reason: 'agent_suspended' };
  if (policy.allowedCurrencies !== 'any' && !policy.allowedCurrencies.has(req.amount.currency)) {
    return { kind: 'deny', reason: 'currency_not_allowed' };
  }
  const mandateOk = checkMandate(mandate, req, now);
  if (!mandateOk.ok) return { kind: 'deny', reason: mandateOk.error };
  if (over(add(spent.agent, req.amount), policy.dailyPerAgent))
    return { kind: 'deny', reason: 'agent_daily_limit' };

  const approvedCart =
    mandate.presence === 'present' && mandate.cartHash !== null && mandate.cartHash === req.cartHash;
  if (approvedCart) return { kind: 'allow' };

  const reasons: StepUpReason[] = [];
  if (compare(req.amount, policy.perTransactionMax) > 0) reasons.push('over_transaction_limit');
  if (mandate.presence === 'not_present' && compare(req.amount, policy.humanNotPresentMax) > 0) {
    reasons.push('human_not_present_limit');
  }
  if (over(add(spent.consumer, req.amount), policy.dailyPerConsumer)) reasons.push('consumer_daily_limit');
  return reasons.length === 0 ? { kind: 'allow' } : { kind: 'step_up', reasons };
}
