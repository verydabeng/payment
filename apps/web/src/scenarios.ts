import type { Api, PaymentView, Result } from './api.ts';

/** Test cards per simulated provider (see the README's simulator table). */
export const CARDS = {
  stripe: {
    approve: 'pm_card_visa',
    decline: 'pm_card_chargeDeclinedInsufficientFunds',
    action: 'pm_card_authenticationRequired',
    prefix: 'pm_',
  },
  checkout: { approve: 'tok_sim_approve', decline: 'tok_sim_decline', action: 'tok_sim_3ds', prefix: 'tok_' },
  square: {
    approve: 'cnon:card-nonce-ok',
    decline: 'cnon:card-nonce-declined',
    action: 'cnon:card-nonce-requires-verification',
    prefix: 'cnon:',
  },
} as const;
export type ProviderKey = keyof typeof CARDS;
export const PROVIDERS: readonly ProviderKey[] = ['stripe', 'checkout', 'square'];
export const PROVIDER_NAMES: Readonly<Record<ProviderKey, string>> = {
  stripe: 'Stripe',
  checkout: 'Checkout.com',
  square: 'Square',
};

/** What a card does, for the manual console. `skip` sends no token: the provider is not tried. */
export const BEHAVIOURS = {
  approve: 'Approves',
  decline: 'Declines (insufficient funds)',
  action: 'Needs 3DS / SCA',
  unreachable: 'Connection refused',
  timeout_after_processing: 'Charges, response lost',
  capture_timeout: 'Approves; capture response lost',
  refund_timeout: 'Approves; refund response lost',
  chaotic_webhooks: 'Approves; chaotic webhooks',
  skip: 'No card for this provider',
} as const;
export type Behaviour = keyof typeof BEHAVIOURS;
export const isBehaviour = (v: string): v is Behaviour => Object.hasOwn(BEHAVIOURS, v);

export function token(provider: ProviderKey, behaviour: Behaviour): string | null {
  const c = CARDS[provider];
  if (behaviour === 'skip') return null;
  if (behaviour === 'approve' || behaviour === 'decline' || behaviour === 'action') return c[behaviour];
  return `${c.prefix}sim_${behaviour}`;
}

export function tokens(cards: Readonly<Partial<Record<ProviderKey, Behaviour>>>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const p of PROVIDERS) {
    const t = token(p, cards[p] ?? 'approve');
    if (t !== null) out[p] = t;
  }
  return out;
}

export interface Step {
  readonly text: string;
  readonly ok: boolean;
}
export interface Verdict {
  readonly ok: boolean;
  readonly text: string;
}
export interface Outcome {
  /** The payment to follow in the timeline. */
  readonly paymentId: string | null;
  readonly verdict: Verdict;
}

export interface Scenario {
  readonly id: string;
  readonly title: string;
  /** The failure, in one line. */
  readonly setup: string;
  /** What the system should do about it, in one line. */
  readonly expect: string;
  /** Keep following the timeline this long after the steps (webhooks, alarms). */
  readonly watchMs: number;
  run(api: Api, log: (s: Step) => void): Promise<Outcome>;
}

const describe = (label: string, r: Result<PaymentView>): Step =>
  r.ok
    ? {
        ok: true,
        text: `${label} → ${String(r.status)} ${r.value.status}${r.value.provider === null ? '' : ` via ${r.value.provider}`}`,
      }
    : { ok: false, text: `${label} → ${String(r.status)} ${r.type}: ${r.message}` };

async function step(
  log: (s: Step) => void,
  label: string,
  work: Promise<Result<PaymentView>>,
): Promise<Result<PaymentView>> {
  const r = await work;
  log(describe(label, r));
  return r;
}

const fail = (text: string): Outcome => ({ paymentId: null, verdict: { ok: false, text } });

export const SCENARIOS: readonly Scenario[] = [
  {
    id: 'happy',
    title: 'Happy path',
    setup: 'Stripe approves.',
    expect: 'Authorize, capture, then a partial refund; webhooks confirm what we already know.',
    watchMs: 3_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $25.00',
        api.create({ amount: '25.00', capture_method: 'manual', payment_tokens: tokens({}) }),
      );
      if (!p.ok) return fail('authorize failed');
      await step(log, 'capture in full', api.capture(p.value.id, null));
      const r = await step(log, 'refund $5.00', api.refund(p.value.id, '5.00'));
      const ok =
        r.ok && r.value.captured.value === '25.00' && r.value.refunds.some((x) => x.status === 'succeeded');
      return {
        paymentId: p.value.id,
        verdict: { ok, text: ok ? 'Captured $25.00, refunded $5.00.' : 'unexpected state' },
      };
    },
  },
  {
    id: 'failover',
    title: 'Failover',
    setup: 'Stripe and Checkout.com refuse the connection.',
    expect: 'Provably never sent, so it is safe to try the next provider: Square approves.',
    watchMs: 2_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $40.00',
        api.create({
          amount: '40.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'unreachable', checkout: 'unreachable' }),
        }),
      );
      const ok = p.ok && p.value.status === 'authorized' && p.value.provider === 'square';
      return {
        paymentId: p.ok ? p.value.id : null,
        verdict: {
          ok,
          text: ok ? 'Authorized on Square, the third provider.' : 'did not fail over to Square',
        },
      };
    },
  },
  {
    id: 'lost-response',
    title: 'Lost response',
    setup: 'Stripe charges the card, then the response is lost.',
    expect: 'Never fail over after an ambiguous outcome: retry Stripe with the same idempotency key.',
    watchMs: 2_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $18.00',
        api.create({
          amount: '18.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'timeout_after_processing' }),
        }),
      );
      const ok = p.ok && p.value.provider === 'stripe' && p.value.status === 'authorized';
      return {
        paymentId: p.ok ? p.value.id : null,
        verdict: {
          ok,
          text: ok ? 'One charge on Stripe; Checkout.com and Square were never asked.' : 'unexpected outcome',
        },
      };
    },
  },
  {
    id: 'decline',
    title: 'Decline is final',
    setup: 'Stripe declines for insufficient funds.',
    expect: 'A decline is the bank’s answer, not an outage: no failover, no retry.',
    watchMs: 1_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $99.00',
        api.create({
          amount: '99.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'decline' }),
        }),
      );
      const ok = p.ok && p.value.status === 'declined' && p.value.provider === 'stripe';
      return {
        paymentId: p.ok ? p.value.id : null,
        verdict: {
          ok,
          text: ok
            ? `Declined (${p.value.decline?.reason ?? 'unknown'}), stayed on Stripe.`
            : 'unexpected outcome',
        },
      };
    },
  },
  {
    id: 'async-capture',
    title: 'Async capture',
    setup: 'Checkout.com accepts captures asynchronously (202).',
    expect: 'The payment waits in capture_pending until the webhook arrives; then we re-sync the full state.',
    watchMs: 4_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $30.00',
        api.create({
          amount: '30.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'skip' }),
        }),
      );
      if (!p.ok) return fail('authorize failed');
      const c = await step(log, 'capture $20.00', api.capture(p.value.id, '20.00'));
      const ok = c.ok && c.value.status === 'capture_pending';
      return {
        paymentId: p.value.id,
        verdict: {
          ok,
          text: ok ? 'capture_pending now; watch the webhook settle it.' : 'unexpected outcome',
        },
      };
    },
  },
  {
    id: 'chaotic-webhooks',
    title: 'Chaotic webhooks',
    setup: 'Stripe’s webhooks arrive late, twice, and out of order.',
    expect: 'Snapshots are monotonic: a stale or repeated event never moves the payment backwards.',
    watchMs: 17_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $20.00',
        api.create({
          amount: '20.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'chaotic_webhooks' }),
        }),
      );
      if (!p.ok) return fail('authorize failed');
      await step(log, 'capture in full', api.capture(p.value.id, null));
      const r = await step(log, 'refund $5.00', api.refund(p.value.id, '5.00'));
      const ok = r.ok && r.value.status === 'captured';
      return {
        paymentId: p.value.id,
        verdict: {
          ok,
          text: ok ? 'Captured and refunded; now watch ~15s of webhook chaos.' : 'unexpected outcome',
        },
      };
    },
  },
  {
    id: 'lost-capture',
    title: 'Lost capture response',
    setup: 'Square completes the capture, then the response is lost.',
    expect: 'Resend under the same intent; Square already completed it, so it is captured once.',
    watchMs: 2_500,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $15.00',
        api.create({
          amount: '15.00',
          capture_method: 'manual',
          payment_tokens: tokens({ stripe: 'skip', checkout: 'skip', square: 'capture_timeout' }),
        }),
      );
      if (!p.ok) return fail('authorize failed');
      const c = await step(log, 'capture in full', api.capture(p.value.id, null));
      const ok = c.ok && c.value.status === 'captured' && c.value.captured.value === '15.00';
      return {
        paymentId: p.value.id,
        verdict: { ok, text: ok ? 'Captured $15.00, exactly once.' : 'unexpected outcome' },
      };
    },
  },
  {
    id: 'racing-refunds',
    title: 'Racing refunds',
    setup: 'Two $15.00 refunds on a $20.00 payment, sent at the same time.',
    expect: 'The refund amount is reserved before calling the provider: only one can win.',
    watchMs: 2_000,
    async run(api: Api, log: (s: Step) => void): Promise<Outcome> {
      const p = await step(
        log,
        'authorize $20.00 (auto capture)',
        api.create({ amount: '20.00', capture_method: 'automatic', payment_tokens: tokens({}) }),
      );
      if (!p.ok) return fail('authorize failed');
      const [a, b] = await Promise.all([api.refund(p.value.id, '15.00'), api.refund(p.value.id, '15.00')]);
      log(describe('refund A $15.00', a));
      log(describe('refund B $15.00', b));
      const after = await api.get(p.value.id);
      const refunded = after.ok ? after.value.refunds.filter((x) => x.status !== 'failed').length : -1;
      const ok = [a, b].filter((x) => x.ok).length === 1 && refunded === 1;
      return {
        paymentId: p.value.id,
        verdict: {
          ok,
          text: ok
            ? 'One refund went through; the other was refused before reaching Stripe.'
            : 'unexpected outcome',
        },
      };
    },
  },
];
