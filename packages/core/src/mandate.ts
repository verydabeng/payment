import type { Instant, TenantId } from './ids.ts';
import { add, compare, subtract, zero, type Money } from './money.ts';
import { err, ok, type Result } from './result.ts';

/**
 * Canonical record of a consumer's consent for an agent to pay (ADR 0004). Protocol adapters
 * (ACP allowance, AP2 intent/cart mandates) verify their artefact and produce one of these.
 */
export type HumanPresence = 'present' | 'not_present';
export type MandateUsage =
  { readonly kind: 'one_time' } | { readonly kind: 'multi'; readonly maxUses: number };
export type MandateStatus = 'active' | 'consumed' | 'revoked';

export interface Mandate {
  readonly id: string;
  readonly tenantId: TenantId;
  readonly agentId: string;
  readonly consumerId: string;
  readonly protocol: string;
  readonly presence: HumanPresence;
  readonly maxAmount: Money;
  readonly usage: MandateUsage;
  /** If set, the request must be for exactly this checkout / cart (human-present approvals). */
  readonly checkoutRef: string | null;
  readonly cartHash: string | null;
  readonly notBefore: Instant;
  readonly expiresAt: Instant;
  /** Reserved or spent so far; a declined payment releases its reservation. */
  readonly reserved: Money;
  readonly uses: number;
  readonly status: MandateStatus;
}

export interface MandateRequest {
  readonly tenantId: TenantId;
  readonly agentId: string;
  readonly amount: Money;
  readonly checkoutRef: string | null;
  readonly cartHash: string | null;
}

export type MandateRejection =
  | 'mandate_revoked'
  | 'mandate_consumed'
  | 'mandate_not_yet_valid'
  | 'mandate_expired'
  | 'wrong_merchant'
  | 'wrong_agent'
  | 'checkout_mismatch'
  | 'cart_mismatch'
  | 'currency_mismatch'
  | 'exceeds_allowance'
  | 'uses_exhausted';

export const remainingAllowance = (m: Mandate): Money => {
  const r = subtract(m.maxAmount, m.reserved);
  // reserved never exceeds maxAmount (reserveMandate checks), so this only guards corrupt data
  return r.ok ? r.value : zero(m.maxAmount.currency);
};

const maxUses = (u: MandateUsage): number => (u.kind === 'one_time' ? 1 : u.maxUses);

/** Every check from ADR 0004 §2 control 2, in a fixed order so the first failure is reported. */
export function checkMandate(m: Mandate, req: MandateRequest, now: Instant): Result<null, MandateRejection> {
  if (m.status === 'revoked') return err('mandate_revoked');
  if (m.status === 'consumed') return err('mandate_consumed');
  if (now < m.notBefore) return err('mandate_not_yet_valid');
  if (now >= m.expiresAt) return err('mandate_expired');
  if (m.tenantId !== req.tenantId) return err('wrong_merchant');
  if (m.agentId !== req.agentId) return err('wrong_agent');
  if (m.checkoutRef !== null && m.checkoutRef !== req.checkoutRef) return err('checkout_mismatch');
  if (m.cartHash !== null && m.cartHash !== req.cartHash) return err('cart_mismatch');
  if (m.maxAmount.currency !== req.amount.currency) return err('currency_mismatch');
  if (m.uses >= maxUses(m.usage)) return err('uses_exhausted');
  if (compare(req.amount, remainingAllowance(m)) > 0) return err('exceeds_allowance');
  return ok(null);
}

/** Reserve the amount against the mandate. Must run in the mandate's single writer (atomic consume). */
export function reserveMandate(
  m: Mandate,
  req: MandateRequest,
  now: Instant,
): Result<Mandate, MandateRejection> {
  const check = checkMandate(m, req, now);
  if (!check.ok) return check;
  const reserved = add(m.reserved, req.amount);
  if (!reserved.ok) return err('currency_mismatch');
  const uses = m.uses + 1;
  const exhausted = uses >= maxUses(m.usage) || compare(reserved.value, m.maxAmount) >= 0;
  return ok({ ...m, reserved: reserved.value, uses, status: exhausted ? 'consumed' : 'active' });
}

/** The payment didn't happen (declined / failed): give the allowance and the use back. */
export function releaseMandate(m: Mandate, amount: Money): Mandate {
  const reserved = subtract(m.reserved, amount);
  if (!reserved.ok || m.status === 'revoked') return m;
  return { ...m, reserved: reserved.value, uses: Math.max(0, m.uses - 1), status: 'active' };
}

export const revokeMandate = (m: Mandate): Mandate => ({ ...m, status: 'revoked' });
