import { z } from 'zod';

/** Only the fields we read (docs/providers/checkout.md). Checkout uses `_links` on payment responses. */
const Links = z.object({ redirect: z.object({ href: z.string() }).nullish() }).nullish();

export const PaymentStatus = z.enum([
  'Pending',
  'Authorized',
  'Card Verified',
  'Declined',
  'Captured',
  'Partially Captured',
  'Voided',
  'Canceled',
  'Expired',
  'Refunded',
  'Partially Refunded',
  'Paid',
]);
export type PaymentStatus = z.infer<typeof PaymentStatus>;

/** POST /payments (201/202) and GET /payments/{id}. */
export const Payment = z.object({
  id: z.string(),
  status: PaymentStatus,
  approved: z.boolean().nullish(),
  amount: z.number().int().nullish(),
  currency: z.string().nullish(),
  response_code: z.string().nullish(),
  balances: z
    .object({
      total_authorized: z.number().int(),
      total_captured: z.number().int(),
      total_refunded: z.number().int(),
    })
    .nullish(),
  _links: Links,
});
export type Payment = z.infer<typeof Payment>;

/** 202 from /captures, /voids, /refunds. */
export const ActionAccepted = z.object({ action_id: z.string() });

/** GET /payments/{id}/actions */
export const Actions = z.array(
  z.object({
    id: z.string(),
    type: z.string(),
    amount: z.number().int().nullish(),
    approved: z.boolean().nullish(),
    response_code: z.string().nullish(),
  }),
);

export const ErrorBody = z.object({
  error_type: z.string().nullish(),
  error_codes: z.array(z.string()).nullish(),
});

export const Event = z.object({
  id: z.string(),
  type: z.string(),
  created_on: z.string(),
  data: z.object({
    id: z.string(),
    action_id: z.string().nullish(),
    amount: z.number().int().nullish(),
    currency: z.string().nullish(),
    response_code: z.string().nullish(),
  }),
});
