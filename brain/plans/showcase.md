# Showcase: a public, keyless demo on Cloudflare

Decided 2026-12-09 with the user: this is a pet project that doubles as a portfolio piece. It is deployed
on Cloudflare with **simulated** Stripe, Checkout.com and Square only: no real keys, no real money.
The pitch is behaviour under failure: a visitor breaks things and watches the orchestrator recover.

## Steps (in order)

1. ✅ Merge `hardening` into `main`.
2. ✅ Checkout.com and Square simulators beside the Stripe one, with the same fault tokens
   (`*sim_unreachable`, `*sim_timeout_after_processing`), routed by `*.sim` base URLs.
3. Simulators send signed webhooks to `/webhooks/:tenant/:provider` (late, duplicate, out of order).
4. Simulator state in a Durable Object. Today each isolate holds its own in-memory simulator, so a payment
   whose DO moves isolate (eviction, recovery) asks a simulator that has never seen it.
5. Event timeline per payment (backlog "Now"): every provider call, webhook and status change.
6. Sandbox per visitor: anonymous tenant + API key per browser session, TTL, rate limit, Turnstile.
7. Frontend as static assets in the same Worker: scenario runner, demo checkout, "how it's built".
8. Deploy on a verydabeng.com subdomain. **Needs the user's go-ahead.**

## Constraints

- Neutral branding. Name the providers in text ("simulated Stripe"); never copy their checkout UI or logos.
- Workers Free allows 1,000 KV writes/day; each payment writes the index and the watch list. Paid ($5/mo)
  before sharing the link widely.
- Simulators are the only providers enabled in the deployed config.
