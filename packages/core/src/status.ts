/** ISO 20022 transaction status codes used for external reporting (ExternalPaymentTransactionStatus1Code subset). */
export type Iso20022Status = 'RCVD' | 'PDNG' | 'ACCP' | 'ACSC' | 'RJCT' | 'CANC';

export type PaymentStatus =
  | 'created'
  | 'unknown'
  | 'requires_action'
  | 'authorized'
  | 'capture_pending'
  | 'void_pending'
  | 'partially_captured'
  | 'captured'
  | 'voided'
  | 'expired'
  | 'declined'
  | 'failed';

interface StatusInfo {
  readonly iso20022: Iso20022Status;
  /** Lifecycle order. Async snapshots (webhooks, polling) may only move a payment to an equal-or-higher rank. */
  readonly rank: number;
  readonly terminal: boolean;
  /** Legal next states for command outcomes (our own calls). */
  readonly next: readonly PaymentStatus[];
}

/** The single source of truth for the payment lifecycle. Every status must appear (enforced by `satisfies`). */
export const LIFECYCLE = {
  created: {
    iso20022: 'RCVD',
    rank: 0,
    terminal: false,
    next: ['requires_action', 'authorized', 'captured', 'declined', 'failed', 'unknown'],
  },
  unknown: {
    iso20022: 'PDNG',
    rank: 0,
    terminal: false,
    next: ['requires_action', 'authorized', 'captured', 'declined', 'failed', 'voided'],
  },
  requires_action: {
    iso20022: 'PDNG',
    rank: 1,
    terminal: false,
    next: ['authorized', 'captured', 'declined', 'failed', 'expired'],
  },
  authorized: {
    iso20022: 'ACCP',
    rank: 2,
    terminal: false,
    next: ['capture_pending', 'partially_captured', 'captured', 'void_pending', 'voided', 'expired'],
  },
  capture_pending: {
    iso20022: 'PDNG',
    rank: 3,
    terminal: false,
    next: ['partially_captured', 'captured', 'authorized'],
  },
  void_pending: { iso20022: 'PDNG', rank: 3, terminal: false, next: ['voided', 'authorized'] },
  partially_captured: {
    iso20022: 'ACSC',
    rank: 4,
    terminal: false,
    next: ['capture_pending', 'partially_captured', 'captured'],
  },
  captured: { iso20022: 'ACSC', rank: 5, terminal: true, next: [] },
  voided: { iso20022: 'CANC', rank: 5, terminal: true, next: [] },
  expired: { iso20022: 'CANC', rank: 5, terminal: true, next: [] },
  declined: { iso20022: 'RJCT', rank: 5, terminal: true, next: [] },
  failed: { iso20022: 'RJCT', rank: 5, terminal: true, next: [] },
} as const satisfies Record<PaymentStatus, StatusInfo>;

export const PAYMENT_STATUSES: readonly PaymentStatus[] = Object.keys(LIFECYCLE).filter(
  (s): s is PaymentStatus => s in LIFECYCLE,
);

export function canTransition(from: PaymentStatus, to: PaymentStatus): boolean {
  const next: readonly PaymentStatus[] = LIFECYCLE[from].next;
  return next.includes(to);
}

function reachableFrom(start: PaymentStatus): ReadonlySet<PaymentStatus> {
  const seen = new Set<PaymentStatus>();
  const queue: PaymentStatus[] = [...LIFECYCLE[start].next];
  for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
    if (seen.has(s)) continue;
    seen.add(s);
    queue.push(...LIFECYCLE[s].next);
  }
  return seen;
}

const REACHABLE: ReadonlyMap<PaymentStatus, ReadonlySet<PaymentStatus>> = new Map(
  PAYMENT_STATUSES.map((s) => [s, reachableFrom(s)]),
);

/**
 * Snapshot transitions (webhooks, polling) may skip intermediate states, because the provider can be
 * several steps ahead of us, but they must be reachable through the lifecycle and never go backwards.
 * A late "authorized" webhook can't undo a capture.
 */
export function acceptsSnapshot(from: PaymentStatus, to: PaymentStatus): boolean {
  return (REACHABLE.get(from)?.has(to) ?? false) && LIFECYCLE[to].rank >= LIFECYCLE[from].rank;
}

export const isTerminal = (s: PaymentStatus): boolean => LIFECYCLE[s].terminal;
export const iso20022 = (s: PaymentStatus): Iso20022Status => LIFECYCLE[s].iso20022;
export const isCaptured = (s: PaymentStatus): boolean => s === 'captured' || s === 'partially_captured';
