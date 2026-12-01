/** Canonical decline reasons, each anchored to an ISO 8583 response code. Every provider code maps onto one of these. */
export const DECLINE_REASONS = {
  do_not_honor: { iso8583: '05', description: 'Do not honour' },
  insufficient_funds: { iso8583: '51', description: 'Insufficient funds' },
  expired_card: { iso8583: '54', description: 'Expired card' },
  incorrect_cvc: { iso8583: 'N7', description: 'CVV2 failure' },
  incorrect_address: { iso8583: '05', description: 'Address verification failed' },
  card_not_supported: { iso8583: '57', description: 'Transaction not permitted to cardholder' },
  fraud_suspected: { iso8583: '59', description: 'Suspected fraud' },
  limit_exceeded: { iso8583: '61', description: 'Exceeds amount limit' },
  authentication_required: { iso8583: '1A', description: 'Additional customer authentication required' },
  issuer_unavailable: { iso8583: '91', description: 'Issuer or switch inoperative' },
  generic: { iso8583: '05', description: 'Declined' },
} as const satisfies Record<string, { iso8583: string; description: string }>;

export type DeclineReason = keyof typeof DECLINE_REASONS;

/** Soft declines may succeed on a later customer retry; hard declines won't without a change. */
export type DeclineKind = 'soft' | 'hard';
