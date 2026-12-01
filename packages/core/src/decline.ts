/** Canonical decline reasons, each anchored to an ISO 8583 response code. Every provider code maps onto one of these. */
export const DECLINE_REASONS = {
  do_not_honor: { iso8583: '05', description: 'Do not honour', kind: 'soft' },
  insufficient_funds: { iso8583: '51', description: 'Insufficient funds', kind: 'soft' },
  expired_card: { iso8583: '54', description: 'Expired card', kind: 'hard' },
  incorrect_cvc: { iso8583: 'N7', description: 'CVV2 failure', kind: 'soft' },
  incorrect_address: { iso8583: '05', description: 'Address verification failed', kind: 'soft' },
  card_not_supported: { iso8583: '57', description: 'Transaction not permitted to cardholder', kind: 'hard' },
  fraud_suspected: { iso8583: '59', description: 'Suspected fraud', kind: 'hard' },
  limit_exceeded: { iso8583: '61', description: 'Exceeds amount limit', kind: 'soft' },
  authentication_required: {
    iso8583: '1A',
    description: 'Additional customer authentication required',
    kind: 'soft',
  },
  issuer_unavailable: { iso8583: '91', description: 'Issuer or switch inoperative', kind: 'soft' },
  generic: { iso8583: '05', description: 'Declined', kind: 'soft' },
} as const satisfies Record<string, { iso8583: string; description: string; kind: DeclineKind }>;

export type DeclineReason = keyof typeof DECLINE_REASONS;

export const declineKind = (reason: DeclineReason): DeclineKind => DECLINE_REASONS[reason].kind;

/** Soft declines may succeed on a later customer retry; hard declines won't without a change. */
export type DeclineKind = 'soft' | 'hard';
