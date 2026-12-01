# Provider comparison & canonical model decisions

Per-provider details: [stripe.md](stripe.md) · [checkout.md](checkout.md) · [square.md](square.md)

## Matrix

| Concern                    | Stripe                                              | Checkout.com                                  | Square                                                 |
| -------------------------- | --------------------------------------------------- | --------------------------------------------- | ------------------------------------------------------ |
| Body format                | form-urlencoded                                     | JSON                                          | JSON                                                   |
| Auth                       | Bearer secret key                                   | Bearer secret key (+ `processing_channel_id`) | Bearer access token (+ `location_id`)                  |
| Versioning                 | `Stripe-Version`                                    | path / none                                   | `Square-Version`                                       |
| Currency casing            | lowercase                                           | UPPERCASE                                     | UPPERCASE (fixed per location)                         |
| Amount                     | int minor units                                     | int minor units                               | `{amount, currency}` minor units                       |
| Auth-only flag             | `capture_method=manual`                             | `capture:false`                               | `autocomplete:false`                                   |
| Capture                    | sync, partial ✅                                    | **async 202**, partial ✅                     | sync, **full only** ❌                                 |
| Void                       | sync                                                | **async 202**                                 | sync (+ void-by-idempotency-key)                       |
| Refund                     | sync-ish (refund has its own status), partial ✅    | **async 202**, partial ✅                     | refund object w/ status, partial ✅                    |
| Authorized state           | `requires_capture`                                  | `Authorized`                                  | `APPROVED`                                             |
| Captured state             | `succeeded`                                         | `Captured` / `Partially Captured`             | `COMPLETED`                                            |
| Decline signalled as       | HTTP **402** + PI back to `requires_payment_method` | HTTP **201** `approved:false`                 | HTTP **400** `PAYMENT_METHOD_ERROR`                    |
| 3DS signal                 | `requires_action` + `next_action`                   | 202 `Pending` + `_links.redirect`             | 402 `CARD_DECLINED_VERIFICATION_REQUIRED` (client SDK) |
| Idempotency key            | header `Idempotency-Key` ≤255                       | header `Cko-Idempotency-Key`                  | body `idempotency_key` ≤**45**                         |
| Key retention              | ≥24h                                                | 72h                                           | undocumented                                           |
| Caches errors?             | **yes, incl. 500**                                  | **no, only 2xx**                              | 2xx (errors ⚠️)                                        |
| Concurrent same key        | 409                                                 | 409                                           | ⚠️                                                     |
| Webhook signature          | `t.body` HMAC-SHA256 hex, with timestamp            | body HMAC-SHA256 hex, **no timestamp**        | **url+body** HMAC-SHA256 base64                        |
| Event id                   | `evt_…`                                             | `evt_…`                                       | `event_id`                                             |
| Event semantics            | specific (`payment_intent.succeeded`)               | specific (`payment_captured`)                 | **generic** (`payment.updated`)                        |
| Ordering                   | not guaranteed                                      | not guaranteed                                | not guaranteed                                         |
| Webhook retries            | sandbox ~3× hours; live 3 days                      | 8× over ~42h                                  | ≤24h backoff                                           |
| Ambiguous-outcome recovery | GET + `metadata` lookup                             | GET by id / reference ⚠️                      | **CancelPaymentByIdempotencyKey**, GET                 |

## What the differences tell us

1. **Status semantics differ, and so does the HTTP code for a decline (402 vs 201 vs 400).** A generic "HTTP 2xx = success" rule is wrong for all three. Each adapter needs its own **outcome classifier**.
2. **Sync vs async post-auth operations.** Checkout.com returns 202 for capture, void and refund. The canonical model needs **in-flight states** (`CAPTURE_PENDING`, `REFUND_PENDING`) and must treat the webhook as the source of truth.
3. **Capabilities vary** (partial capture, void-by-key, multi-currency per account). These become a `ProviderCapabilities` descriptor that routing reads. They don't belong in `if (provider == X)` checks.
4. **Idempotency semantics vary** (cache errors or not, length limits, header or body). Our attempt id has to fit in 45 chars, so we use a UUID (36). The rule "5xx/timeout ⇒ Ambiguous, never fail over" holds for all three.
5. **Webhook verification varies** (timestamp, URL binding, encoding). Each adapter has its own `WebhookVerifier`. The app passes it raw bytes, headers and the public URL.
6. **Event naming varies** (specific vs generic). Adapters map the **object state** in the event payload to a canonical snapshot rather than mapping event names. This is more robust for all three.

## Canonical model decisions

**Derived from common standards, not from any one provider** (see [ADR 0001](../adr/0001-canonical-payment-model.md)):

| Concept                               | Standard we align to                                                                                                                                                                                                                                                                       |
| ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Currency + minor-unit exponent        | **ISO 4217** (`USD`=2, `JPY`=0, `KWD`=3). `Money` validates the exponent                                                                                                                                                                                                                   |
| Operation names                       | **ISO 20022 card acceptor (CAPE / `caaa`)** terms: _Authorisation_, _Completion_ (capture), _Cancellation_ (void), _Refund_                                                                                                                                                                |
| Decline reasons                       | **ISO 8583 response codes** (`05` do not honour, `51` insufficient funds, `54` expired card, `59` suspected fraud, `61` exceeds limit, `N7`/`82` CVV, `57` not permitted, `1A`/`65` SCA required, `91` issuer unavailable, `96` system error). Every provider decline maps to one of these |
| Payment status for external reporting | Each canonical status also exposes an **ISO 20022 transaction status code** (`RCVD`, `PDNG`, `ACCP`, `ACSC`, `RJCT`, `CANC`), so downstream systems see a standard vocabulary                                                                                                              |
| Country                               | ISO 3166-1 alpha-2                                                                                                                                                                                                                                                                         |
| Timestamps                            | RFC 3339 / UTC                                                                                                                                                                                                                                                                             |

**Canonical (owned by us, identical for every provider)**

- `Money(amountMinor: Long, currency: CurrencyCode)`, always uppercase ISO-4217. Adapters handle casing.
- `PaymentStatus`: `CREATED, REQUIRES_ACTION, AUTHORIZED, CAPTURE_PENDING, CAPTURED, PARTIALLY_CAPTURED, VOID_PENDING, VOIDED, DECLINED, FAILED, EXPIRED, UNKNOWN`
- Refund is a separate entity: `RefundStatus`: `PENDING, SUCCEEDED, FAILED`. The payment derives `refundedAmount`, and we don't keep a refund state on the payment status.
- `Outcome` (result of every adapter call): `Success(snapshot)`, `Pending(snapshot)` (async accepted), `ActionRequired(snapshot, action)`, `Declined(reason, soft|hard, providerCode)`, `Rejected(InvalidRequest|Auth|Config)`, `Retryable(rateLimited, retryAfter?)`, `Ambiguous(cause)`.
- `DeclineReason` (each carries its ISO 8583 code): `INSUFFICIENT_FUNDS(51), EXPIRED_CARD(54), INCORRECT_CVC(N7), INCORRECT_ADDRESS(N/A, AVS), DO_NOT_HONOR(05), FRAUD_SUSPECTED(59), CARD_NOT_SUPPORTED(57), LIMIT_EXCEEDED(61), AUTHENTICATION_REQUIRED(1A), ISSUER_UNAVAILABLE(91), GENERIC(05)`
- Canonical status → ISO 20022 code: `CREATED→RCVD`, `REQUIRES_ACTION/CAPTURE_PENDING/VOID_PENDING/UNKNOWN→PDNG`, `AUTHORIZED→ACCP`, `CAPTURED/PARTIALLY_CAPTURED→ACSC`, `DECLINED/FAILED→RJCT`, `VOIDED/EXPIRED→CANC`.
- `ProviderSnapshot`: `providerRef, status, authorizedAmount, capturedAmount, refundedAmount, providerVersion?/updatedAt?` (version/updatedAt guards against stale out-of-order events).
- `CanonicalEvent`: `providerEventId, providerRef, snapshot` (state-based; the app diffs it against what it holds).
- `ProviderCapabilities`: `partialCapture, multiplePartialRefunds, asyncPostAuthOps, voidByIdempotencyKey, currencies, threeDs`.

**Normalized by adapters**

- Currency casing, amount envelope, auth-only flag, decline signalling, idempotency key placement, webhook signature scheme.

**Kept provider-specific (opaque `metadata: Map<String,String>` + raw JSONB)**

- `next_action`/redirect payloads, `processing_channel_id`, `location_id`, raw response codes, AVS/CVV detail, action ids.

**Rules that fall out of this**

- Failover is allowed only on `Retryable` (after retries are exhausted) or `Rejected(Config/Auth)` for that provider. **Never on `Ambiguous` or `Declined`.**
- `Ambiguous` → payment `UNKNOWN` → reconciliation uses `fetch`, or Square's void-by-key.
- Out-of-order events are handled because transitions are **monotonic** on the state lattice (`CAPTURED` can't go back to `AUTHORIZED`), with snapshot version as a tie-breaker.
- A new provider = implement `PaymentProviderAdapter` + declare its capabilities + pass the contract suite.
