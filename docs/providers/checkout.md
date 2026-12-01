# Checkout.com — API spec analysis

> Scope: Unified Payments API, card payments. Researched 2026-12-01.
> Sources: [Accept a payment](https://www.checkout.com/docs/payments/accept-payments/accept-a-payment-using-the-payments-api), [Idempotency](https://www.checkout.com/docs/developer-resources/api/idempotency), [API response codes](https://www.checkout.com/docs/developer-resources/codes/api-response-codes), [Event types](https://www.checkout.com/docs/developer-resources/event-notifications/event-types), [Receive webhooks](https://www.checkout.com/docs/developer-resources/event-notifications/receive-webhooks)
> ⚠️ = could not be fully confirmed from the docs; verify against the sandbox in Milestone 5.

## 1. Auth & environments

|          |                                                                                                                                  |
| -------- | -------------------------------------------------------------------------------------------------------------------------------- |
| Base URL | `https://{prefix}.api.sandbox.checkout.com` (**account-specific prefix**, see Dashboard → Developers) / prod `…api.checkout.com` |
| Auth     | `Authorization: Bearer sk_sbox_…` (secret key) ⚠️ OAuth client-credentials is also supported                                     |
| Required | `processing_channel_id` (`pc_…`) on payment requests                                                                             |
| Body     | JSON                                                                                                                             |

## 2. Lifecycle — payment `status`

From POST /payments: `Authorized`, `Pending` (3DS/async), `Card Verified` (0-amount), `Declined`.
From GET /payments/{id} ⚠️: also `Captured`, `Partially Captured`, `Voided`, `Refunded`, `Partially Refunded`, `Canceled`, `Expired`, `Paid`.

There is also a separate **actions** model: each operation (authorization, capture, refund, void) is an action with an `action_id`, and `GET /payments/{id}/actions` lists them.

## 3. Operations

| Op        | Call                                                                                              |
| --------- | ------------------------------------------------------------------------------------------------- |
| Authorize | `POST /payments` `{ source, amount, currency, reference, processing_channel_id, capture: false }` |
| Sale      | same with `capture: true` (default)                                                               |
| Capture   | `POST /payments/{id}/captures` `{ amount?, reference? }` (partial supported) → **202** (async)    |
| Void      | `POST /payments/{id}/voids` `{ reference? }` → 202                                                |
| Refund    | `POST /payments/{id}/refunds` `{ amount?, reference? }` → 202 (partial, multiple)                 |
| Get       | `GET /payments/{id}`, `GET /payments/{id}/actions`                                                |

⚠️ **Capture, void and refund are asynchronous**: a 202 returns an `action_id`, and the outcome arrives by webhook (`payment_captured` / `payment_capture_declined` …).

## 4. Money

Integer `amount` in minor units, **uppercase ISO** currency (`USD`).

## 5. Instruments (sandbox)

- `source.type = "card"` with raw PAN `4242424242424242`. Needs **SAQ D enablement** on the account, so it may not be on by default.
- `source.type = "token"` with a `tok_…` from Frames / the `/tokens` endpoint (uses the public key `pk_sbox_…`). This is the normal path, and our adapter can call `/tokens` server-side in tests.
- Decline simulation is done by amount or card number. See the Checkout.com test-cards page.

## 6. Idempotency

- Header `Cko-Idempotency-Key` (UUID recommended) on `/payments`, `/captures`, `/refunds`, `/voids`, `/authorizations`, `/cancellations`.
- **Only 2xx responses are cached**, for **72h**. 4xx and 5xx are not cached, so a retry after a 5xx re-executes. That is safe only if nothing was created, which we can't know ⇒ treat 5xx as Ambiguous.
- Concurrent same key → **409**. Docs suggest waiting ≥30s.
- ⚠️ Behaviour for the same key with a different body is undocumented.

## 7. Errors

| HTTP / code                                        | Meaning                                                                                                               | Our class                              |
| -------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| 201 + `approved:true`, `response_code 10xxx`       | approved                                                                                                              | Success                                |
| 201 + `approved:false`, `status:Declined`, `20xxx` | **soft decline** (20051 insufficient funds, 20054 expired, 20005 do-not-honour, 20059 suspected fraud, 20068 timeout) | Declined (soft, retryable by customer) |
| `30xxx`                                            | hard decline                                                                                                          | Declined (hard)                        |
| `4xxxx`                                            | risk/fraud block                                                                                                      | Declined(FRAUD)                        |
| `50xxx`                                            | refund/payout decline                                                                                                 | Declined (on refund)                   |
| 202 `Pending`                                      | 3DS / async                                                                                                           | RequiresAction / Pending               |
| 401                                                | bad key                                                                                                               | AuthError                              |
| 409                                                | idempotency conflict                                                                                                  | Retryable (same key)                   |
| 422                                                | validation (`error_type`, `error_codes[]`)                                                                            | InvalidRequest                         |
| 429                                                | rate limit                                                                                                            | RateLimited                            |
| 5xx / timeout                                      |                                                                                                                       | **Ambiguous**                          |

Note: **a decline is HTTP 201**, not an error status, so the mapper must look at `approved` and `response_code`.

## 8. 3DS

`"3ds": { "enabled": true }` + `success_url` / `failure_url` → 202 `Pending` with `_links.redirect.href`.

## 9. Webhooks (Workflows)

- Header **`Cko-Signature`**: hex HMAC-SHA256 of the **raw body**, keyed with the workflow's signature key. **No timestamp**, so there is no built-in replay protection and dedupe on event id is mandatory. An optional static `Authorization` header can be configured as a second check.
- Payload ⚠️: `{ id: "evt_…", type, version, created_on, data: { id: "pay_…", action_id, amount, currency, response_code, reference, … }, _links }`.
- Delivery: **at least once, order not guaranteed**. 8 retries over 5m, 10m, 15m, 30m, 1h, 4h, 12h, 12h.
- Types: `payment_approved`, `payment_declined`, `payment_pending`, `payment_captured`, `payment_capture_declined`, `payment_capture_pending`, `payment_voided`, `payment_void_declined`, `payment_refunded`, `payment_refund_declined`, `payment_refund_pending`, `payment_expired`, `payment_canceled`, `card_verified`, `card_verification_declined`.

## 10. Quirks

- Account-specific base URL prefix.
- A decline comes back as HTTP 201.
- Post-auth operations are async (202 + webhook), unlike Stripe and Square, which are sync.
- `links` vs `_links` naming is inconsistent between response types.
