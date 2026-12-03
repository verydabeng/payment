# ADR 0001 — Canonical payment model with per-provider anti-corruption adapters

- Status: **Accepted**
- Date: 2026-12-01

## Context

We integrate Stripe, Checkout.com and Square ([comparison](../providers/comparison.md)). They differ in:

- status vocabularies
- how a decline is signalled (HTTP 402 vs 201 vs 400)
- sync vs async post-auth operations
- idempotency semantics
- webhook signature schemes
- capabilities (e.g. Square has no partial capture)

We want to add more providers later without touching the core or the app.

## Decision

1. Core and app code use only a **canonical model**: `Money`, `PaymentStatus`, `Outcome`, `DeclineReason`, `ProviderSnapshot`, `CanonicalEvent`, `ProviderCapabilities`. It is defined in `@payment/core`, which has no provider dependencies and no IO (ADR 0005 replaced the original Kotlin `payment-core` module).
2. Each provider is one module implementing `PaymentProviderAdapter`. It acts as an **anti-corruption layer** made of a client, a request mapper, an outcome classifier, a webhook verifier and an event mapper. Provider DTOs never leave the module.
3. Adapters classify **every** response into an `Outcome`. `Ambiguous` (5xx or timeout after send) is a first-class outcome, and the orchestrator never fails over on it.
4. Webhooks are mapped **by object state, not event name**, into a `ProviderSnapshot`. The app applies only monotonic transitions.
5. Provider differences that affect behaviour are declared as `ProviderCapabilities`. Routing and validation read them, so nothing branches on the provider name.
6. A shared **contract test suite** defines what it means for an adapter to be correct. A new provider is done when it passes.

## Consequences

- Upside: adding provider #4 is a single module. Mapping bugs stay local to one module and are table-testable against the spec docs.
- Downside: features that exist at only one provider (e.g. Stripe's rich `next_action`) end up as opaque metadata unless we promote them to the canonical model. That is a deliberate trade-off.
- The canonical status set includes in-flight states (`CAPTURE_PENDING`, `VOID_PENDING`) because Checkout.com is async. Sync providers simply skip them.

## Standards alignment

The canonical vocabulary is taken from common standards wherever one exists, so that people who adopt this white-label skeleton recognize it. Details are in [comparison.md](../providers/comparison.md#canonical-model-decisions):

- ISO 4217 for currencies and their minor-unit exponents.
- ISO 20022 CAPE (`caaa`) terms for operations: Authorisation, Completion, Cancellation, Refund.
- ISO 8583 response codes for decline reasons.
- ISO 20022 transaction status codes as the external status representation.

These are naming and mapping conventions only. We do **not** parse or emit ISO 20022 XML messages.
