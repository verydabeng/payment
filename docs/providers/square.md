# Square — API spec analysis

> Scope: Payments API v2 + Refunds API, card-not-present. Researched 2026-12-01.
> Sources: [CreatePayment](https://developer.squareup.com/reference/square/payments-api/create-payment), [Payment object](https://developer.squareup.com/reference/square/objects/Payment), [Idempotency](https://developer.squareup.com/docs/build-basics/common-api-patterns/idempotency), [Validate webhooks](https://developer.squareup.com/docs/webhooks/step3validate), [Webhooks overview](https://developer.squareup.com/docs/webhooks-overview), [Sandbox payments](https://developer.squareup.com/docs/devtools/sandbox/payments)
> ⚠️ = verify against the sandbox in Milestone 5.

## 1. Auth & environments

|            |                                                                                     |
| ---------- | ----------------------------------------------------------------------------------- |
| Base URL   | sandbox `https://connect.squareupsandbox.com` / prod `https://connect.squareup.com` |
| Auth       | `Authorization: Bearer <access token>` (sandbox token from the Developer Console)   |
| Versioning | `Square-Version: YYYY-MM-DD` header (pin it)                                        |
| Required   | `location_id` (falls back to the main location if omitted; we always send it)       |
| Body       | JSON                                                                                |

## 2. Lifecycle — Payment `status`

`APPROVED` (authorized, `autocomplete=false`) → `COMPLETED` (captured), or `CANCELED` (voided/expired) / `FAILED`. `PENDING` is for async sources.
`card_details.status` gives a finer view ⚠️: `AUTHORIZED`, `CAPTURED`, `VOIDED`, `FAILED`.
Refunds are separate objects (`PENDING`, `COMPLETED`, `REJECTED`, `FAILED` ⚠️); the payment carries `refunded_money` and `refund_ids`.

## 3. Operations

| Op          | Call                                                                                                                                |
| ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| Authorize   | `POST /v2/payments` `{ idempotency_key, source_id, amount_money:{amount,currency}, location_id, reference_id, autocomplete:false }` |
| Sale        | same with `autocomplete:true` (default)                                                                                             |
| Capture     | `POST /v2/payments/{id}/complete` (**full amount only**, no partial capture)                                                        |
| Void        | `POST /v2/payments/{id}/cancel` (only `APPROVED`)                                                                                   |
| Void-by-key | `POST /v2/payments/cancel` `{ idempotency_key }`: **voids a payment whose create outcome was unknown**                              |
| Refund      | `POST /v2/refunds` `{ idempotency_key, payment_id, amount_money }` (partial, multiple)                                              |
| Get         | `GET /v2/payments/{id}`, `GET /v2/refunds/{id}`                                                                                     |

Uncaptured auths auto-resolve after `delay_duration` (default 7 days for CNP) via `delay_action` (`CANCEL` by default, or `COMPLETE`).

## 4. Money

`amount_money: { amount: <int minor units>, currency: "USD" }`. **The currency must match the seller location's currency**, so one Square location handles one currency.

## 5. Instruments (sandbox)

`source_id`: `cnon:card-nonce-ok` (success), `cnon:card-nonce-declined`, `cnon:card-nonce-rejected-cvv`, `cnon:card-nonce-rejected-postalcode`, `cnon:card-nonce-rejected-expiration`, `cnon:card-nonce-already-used`. Real flows tokenize with the Web Payments SDK.

## 6. Idempotency

- **`idempotency_key` in the request body**, 1–45 chars (so a UUID fits).
- Same key + same request → original response. Same key + different params → error (`IDEMPOTENCY_KEY_REUSED` ⚠️).
- Retention window not documented ⚠️.
- Bonus: **CancelPaymentByIdempotencyKey** resolves an ambiguous create by voiding whatever it may have created.

## 7. Errors

Body: `{ "errors": [ { "category", "code", "detail?", "field?" } ] }`.

| HTTP / code                                                                                                                                                                                             | Our class            |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------- |
| 200 `status: APPROVED/COMPLETED`                                                                                                                                                                        | Success              |
| 400 `CARD_EXPIRED`, `CVV_FAILURE`, `INSUFFICIENT_FUNDS`, `GENERIC_DECLINE`, `ADDRESS_VERIFICATION_FAILURE`, `INVALID_CARD`, `TRANSACTION_LIMIT`, `CARD_NOT_SUPPORTED` (category `PAYMENT_METHOD_ERROR`) | Declined             |
| 400 `CARD_TOKEN_USED`, other `INVALID_REQUEST_ERROR`                                                                                                                                                    | InvalidRequest       |
| 402 `CARD_DECLINED_VERIFICATION_REQUIRED`                                                                                                                                                               | RequiresAction (SCA) |
| 401 / 403 (`CARD_PROCESSING_NOT_ENABLED`)                                                                                                                                                               | AuthError / config   |
| 429 `RATE_LIMITED`                                                                                                                                                                                      | RateLimited          |
| 503 `TEMPORARY_ERROR`                                                                                                                                                                                   | Retryable (same key) |
| other 5xx / timeout                                                                                                                                                                                     | **Ambiguous**        |

Note: **a decline is HTTP 400**, so the mapper must split on `category == PAYMENT_METHOD_ERROR` vs `INVALID_REQUEST_ERROR`.

## 8. 3DS / SCA

Handled client-side by the Web Payments SDK (`verifyBuyer` → `verification_token` passed into CreatePayment). The server only sees 402 `CARD_DECLINED_VERIFICATION_REQUIRED`.

## 9. Webhooks

- Header **`x-square-hmacsha256-signature`** = base64( HMAC-SHA256( signatureKey, **notificationUrl + rawBody** ) ). **The signature includes the exact registered URL**, so the URL behind the Cloudflare proxy must match byte for byte.
- Payload: `{ merchant_id, type, event_id, created_at, data: { type: "payment", id, object: { payment: {...} } } }`.
- Delivery: at least once, retries with backoff for **up to 24h**. Retries carry `square-retry-number` / `square-retry-reason`. No ordering guarantee. Dedupe on `event_id`, and also guard with `payment.version` / `updated_at`.
- Types: `payment.created`, `payment.updated`, `refund.created`, `refund.updated`. These are generic "updated" events, so **status lives in the object**, not in the event type.

## 10. Quirks

- One currency per location.
- No partial capture.
- Idempotency key goes in the body, max 45 chars.
- Declines are HTTP 400.
- Webhook signature is bound to the URL.
- Generic `payment.updated` events mean we map from the object's state, not from the event name.
