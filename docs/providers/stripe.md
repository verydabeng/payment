# Stripe — API spec analysis

> Scope: card payments, server-to-server, API v1 (PaymentIntents). Researched 2026-12-01.
> Sources: [PaymentIntent object](https://docs.stripe.com/api/payment_intents/object), [Idempotency](https://docs.stripe.com/api/idempotent_requests), [Low-level errors](https://docs.stripe.com/error-low-level), [Webhooks](https://docs.stripe.com/webhooks), [Refund object](https://docs.stripe.com/api/refunds/object)

## 1. Auth & environments

|             |                                                                                                   |
| ----------- | ------------------------------------------------------------------------------------------------- |
| Base URL    | `https://api.stripe.com` (same host for test and live; **the key decides the mode**)              |
| Auth        | `Authorization: Bearer sk_test_…` (or HTTP basic with key as username)                            |
| Versioning  | `Stripe-Version: <date>` header; pin it explicitly so account default changes don't break us      |
| Body format | **`application/x-www-form-urlencoded`** requests (nested: `metadata[order_id]=…`), JSON responses |

## 2. Lifecycle — PaymentIntent `status`

`requires_payment_method → requires_confirmation → requires_action → processing → requires_capture → succeeded`, or `canceled`.

| Stripe status             | Meaning                                                                   |
| ------------------------- | ------------------------------------------------------------------------- |
| `requires_payment_method` | No PM attached, **or the last attempt failed** (see `last_payment_error`) |
| `requires_confirmation`   | Waiting for confirm                                                       |
| `requires_action`         | Customer action needed (3DS); `next_action` describes it                  |
| `processing`              | Async processing (mostly non-card methods)                                |
| `requires_capture`        | Authorized, funds held (`capture_method=manual`); `amount_capturable`     |
| `succeeded`               | Captured (`amount_received`)                                              |
| `canceled`                | Voided / expired (`cancellation_reason`)                                  |

Note: a **decline is not its own status**. The PI goes back to `requires_payment_method` with `last_payment_error`. The synchronous confirm call also returns HTTP 402 `card_error`.

## 3. Operations

| Op                  | Call                                                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------- |
| Authorize           | `POST /v1/payment_intents` with `amount, currency, payment_method, confirm=true, capture_method=manual` |
| Sale (auth+capture) | same with `capture_method=automatic` (default is `automatic_async`)                                     |
| Capture             | `POST /v1/payment_intents/{id}/capture` (`amount_to_capture` → **partial capture**, remainder released) |
| Void                | `POST /v1/payment_intents/{id}/cancel` (only before capture)                                            |
| Refund              | `POST /v1/refunds` with `payment_intent`, optional `amount` (partial, multiple allowed)                 |
| Get                 | `GET /v1/payment_intents/{id}`, `GET /v1/refunds/{id}`                                                  |

Refund `status`: `pending, requires_action, succeeded, failed, canceled`.

## 4. Money

Integer `amount` in the **smallest currency unit**. Zero-decimal currencies (JPY, KRW…) are used as-is. **Currency is lowercase ISO** (`usd`). The minimum charge is about $0.50.

## 5. Instruments (sandbox)

`payment_method=pm_card_visa` (success), `pm_card_chargeDeclined`, `pm_card_chargeDeclinedInsufficientFunds`, `pm_card_authenticationRequired` (3DS). Raw PANs need special enablement, so use PM ids.

## 6. Idempotency

- Header `Idempotency-Key` (≤255 chars), works on all POSTs.
- Kept **≥24h**. Same key + different params → error.
- The response is **cached once execution begins, including 500s**. Validation errors, 429s and concurrent-conflict 409s are not cached and can be retried.
- A replayed response carries the header `Idempotent-Replayed: true`.
- 409 means another request with the same key is still running: wait and retry with the **same key**.

## 7. Errors

| HTTP                  | Meaning                                                                                                           | Our class            |
| --------------------- | ----------------------------------------------------------------------------------------------------------------- | -------------------- |
| 400                   | invalid params                                                                                                    | InvalidRequest       |
| 401 / 403             | bad key / permissions                                                                                             | AuthError            |
| 402                   | `card_error` (decline; `decline_code` e.g. `insufficient_funds`, `expired_card`, `fraudulent`, `generic_decline`) | Declined             |
| 409                   | idempotency conflict                                                                                              | Retryable (same key) |
| 424                   | external dependency failed                                                                                        | Retryable            |
| 429                   | rate limit                                                                                                        | RateLimited          |
| 5xx                   | **indeterminate**, may have side effects                                                                          | **Ambiguous**        |
| network timeout/reset | unknown outcome                                                                                                   | **Ambiguous**        |

Error body: `{ "error": { "type", "code", "decline_code", "message", "payment_intent": {...} } }`. The `Stripe-Should-Retry: true|false` response header overrides our own guess.

Stripe's guidance: **never** retry with a new key while the outcome is unknown. Reconcile first with GET, webhooks, or `metadata` matching. ⇒ We put our attempt id into `metadata[attempt_id]`.

## 8. 3DS / customer action

`status=requires_action` and `next_action.type = redirect_to_url | use_stripe_sdk`. Server-only flows can pass `return_url` + `payment_method_options.card.request_three_d_secure`.

## 9. Webhooks

- Header `Stripe-Signature: t=<ts>,v1=<hex>[,v1=…][,v0=…]…`. **signed_payload = `t + "." + rawBody`**, HMAC-SHA256 with the endpoint secret `whsec_…`. Accept if **any** `v1` matches (constant-time compare), ignore `v0` and the debug entries. Tolerance: 5 min.
- Event: `{ id: "evt_…", type, created, data: { object: <PaymentIntent|Refund|Charge> } }` ("snapshot" format; the newer "thin" format exists too, and we use snapshot).
- Delivery: **at least once, no ordering guarantee**. Dedupe on `event.id`. Sandbox retries ~3× over a few hours (live: up to 3 days).
- Relevant types: `payment_intent.succeeded`, `.payment_failed`, `.amount_capturable_updated` (authorized), `.requires_action`, `.canceled`, `.processing`, `charge.refunded`, `refund.updated`/`refund.failed`.

## 10. Quirks

- Form-encoded requests; lowercase currency.
- A decline is an HTTP 402 **and** a PI state, so the mapper has to handle both paths.
- Uncaptured auths expire (≈7 days for cards) → `canceled` with `cancellation_reason=automatic|expired`.
