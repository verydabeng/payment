import { describe, expect, it } from 'vitest';
import {
  acceptsSnapshot,
  canTransition,
  iso20022,
  isTerminal,
  LIFECYCLE,
  PAYMENT_STATUSES,
  type PaymentStatus,
} from '@payment/core';

describe('payment lifecycle', () => {
  it('terminal states have no exits; others do', () => {
    for (const s of PAYMENT_STATUSES) expect(LIFECYCLE[s].next.length === 0, s).toBe(isTerminal(s));
  });

  it('every state is reachable from created', () => {
    const seen = new Set<PaymentStatus>(['created']);
    const queue: PaymentStatus[] = ['created'];
    for (let s = queue.shift(); s !== undefined; s = queue.shift()) {
      for (const n of LIFECYCLE[s].next) {
        if (seen.has(n)) continue;
        seen.add(n);
        queue.push(n);
      }
    }
    expect([...seen].sort()).toEqual([...PAYMENT_STATUSES].sort());
  });

  it.each<[PaymentStatus, PaymentStatus, boolean, boolean]>([
    ['created', 'authorized', true, true],
    ['created', 'captured', true, true],
    ['unknown', 'captured', true, true],
    ['unknown', 'voided', true, true],
    ['authorized', 'captured', true, true],
    // a declined async capture may roll back as a command, never via a late webhook
    ['capture_pending', 'authorized', true, false],
    ['void_pending', 'authorized', true, false],
    ['captured', 'authorized', false, false],
    ['declined', 'authorized', false, false],
    ['authorized', 'declined', false, false],
    ['partially_captured', 'captured', true, true],
    // the provider may be several steps ahead of us: snapshots may skip states, commands may not
    ['created', 'partially_captured', false, true],
    ['requires_action', 'captured', true, true],
  ])('%s -> %s: command=%s snapshot=%s', (from, to, command, snapshot) => {
    expect(canTransition(from, to)).toBe(command);
    expect(acceptsSnapshot(from, to)).toBe(snapshot);
  });

  it('maps to ISO 20022 status codes', () => {
    expect(iso20022('created')).toBe('RCVD');
    expect(iso20022('authorized')).toBe('ACCP');
    expect(iso20022('captured')).toBe('ACSC');
    expect(iso20022('declined')).toBe('RJCT');
    expect(iso20022('voided')).toBe('CANC');
    expect(iso20022('unknown')).toBe('PDNG');
  });
});
