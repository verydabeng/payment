import { z } from 'zod';

/** Only the fields we read (docs/providers/square.md). */
const MoneyBody = z.object({ amount: z.number().int(), currency: z.string() });

export const Payment = z.object({
  id: z.string(),
  status: z.enum(['APPROVED', 'PENDING', 'COMPLETED', 'CANCELED', 'FAILED']),
  amount_money: MoneyBody,
  approved_money: MoneyBody.nullish(),
  refunded_money: MoneyBody.nullish(),
});
export type Payment = z.infer<typeof Payment>;

export const Refund = z.object({
  id: z.string(),
  status: z.enum(['PENDING', 'COMPLETED', 'REJECTED', 'FAILED']),
  amount_money: MoneyBody,
  payment_id: z.string(),
});
export type Refund = z.infer<typeof Refund>;

export const PaymentResponse = z.object({ payment: Payment });
export const RefundResponse = z.object({ refund: Refund });

export const ErrorBody = z.object({
  errors: z.array(z.object({ category: z.string(), code: z.string() })).min(1),
});

export const Event = z.object({
  event_id: z.string(),
  type: z.string(),
  created_at: z.string(),
  data: z.object({
    type: z.string(),
    id: z.string(),
    object: z.object({ payment: Payment.nullish(), refund: Refund.nullish() }),
  }),
});
