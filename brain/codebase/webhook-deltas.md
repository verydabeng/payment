# Webhooks: state vs deltas

Found while adding Checkout.com (2026-12-01).

`applySnapshot` merges amounts with max(), which is only correct for **cumulative state** (Stripe sends the full PaymentIntent; Square sends the full Payment). Checkout.com's `payment_captured` carries **one action's amount**. Two partial captures of 400 and 600 would merge to 600, not 1000.

The rule: a connector returns a `ProviderSnapshot` only when the event holds full state. For delta events it returns `CanonicalEvent.resyncRef`, and the orchestrator runs the `sync` flow (GET, which has `balances`) and applies that result.

Related: `RefundSyncInput` carries `providerPaymentRef` + `currency`, because Checkout.com refunds are actions under the payment and carry no currency.
