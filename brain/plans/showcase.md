# Showcase: a public, keyless demo on Cloudflare

Decided 2026-12-09 with the user: this is a pet project that doubles as a portfolio piece. It is deployed
on Cloudflare with **simulated** Stripe, Checkout.com and Square only: no real keys, no real money.
The pitch is behaviour under failure: a visitor breaks things and watches the orchestrator recover.

## Steps (in order)

1. ✅ Merge `hardening` into `main`.
2. ✅ Checkout.com and Square simulators beside the Stripe one, with the same fault tokens
   (`*sim_unreachable`, `*sim_timeout_after_processing`), routed by `*.sim` base URLs.
3. ✅ Simulators send signed webhooks to `/webhooks/:tenant/:provider` (late, duplicate, out of order).
4. ✅ Simulator state in a Durable Object per tenant and provider: request log replayed on start.
5. ✅ Event timeline per payment: every request, provider call, status change, webhook and recovery step.
6. ✅ Sandbox per visitor: anonymous tenant + API key per browser session, 24 h TTL, rate limits, optional Turnstile.
7. ✅ Frontend (`apps/web`) as static assets in the same Worker: 8 scenarios, a manual console, "how it's built".
8. ✅ Deployed 2026-12-09 to https://payments.verydabeng.com (custom domain, Worker `payment-gateway`).
   KV `INDEX` created; `API_KEY_PEPPER` is a random secret (rotating it invalidates live sandboxes, nothing else).
   Staying on the **free plan** (user's decision, 2026-12-09). Turnstile on since 2026-12-09 (managed mode,
   site key in wrangler.jsonc, `TURNSTILE_SECRET` set by the user; delete the secret to switch verification off).

## Free-plan budget (binding constraint: KV, 1,000 writes / deletes / lists per day, reset 00:00 UTC)

- Spend: 2 writes per sandbox; per payment, the ref index plus watch put/delete. The cron sweep runs every
  30 min (one list each) and touches its cursor only when it changes.
- Past the cap a KV call throws (`isDailyLimit`, `apps/worker/src/capacity.ts`): the Worker answers 503
  `demo_capacity` with `x-demo-capacity-resets-at`, and the page shows a banner and disables actions.
  Over the 100k request cap Cloudflare answers itself (error 1027, not JSON); static assets still load and
  the page treats a non-JSON 429/5xx as "probably capacity".
- Failed index publishes back off 5 s → 1 h (count persisted in the payment DO), so a capped day can't
  turn every payment into a 5-second alarm loop that burns the Durable Objects quota too.

## Constraints

- Neutral branding. Name the providers in text ("simulated Stripe"); never copy their checkout UI or logos.
- Workers Free allows 1,000 KV writes/day; each payment writes the index and the watch list. Paid ($5/mo)
  before sharing the link widely.
- Simulators are the only providers enabled in the deployed config.

## Non-obvious facts (found while building)

- **Simulated refs must be globally unique.** The webhook index is `ref:<provider>:<ref>` across all tenants,
  so each simulator instance namespaces its ids (`pi_sim_<tenant>_1`). Real providers guarantee this.
- **Breakers are per tenant for simulated hosts** (`TenantGuardedTransport`): one visitor's "Stripe down"
  must not trip every visitor's Stripe. Real hosts share one breaker per isolate, as before.
- **Webhook secrets for simulators are derived** (`HMAC(pepper, sim-webhook:<tenant>:<provider>)`) and only
  accepted for providers whose base URL is `*.sim`.
- **Simulated webhooks are delivered in-process** (the simulator DO calls the gateway handler), so the full
  signature check runs without a Worker fetching itself. Origin: `PUBLIC_ORIGIN`, else a fixed internal one.
- **Duplicate webhooks show as "ignored", not "duplicate"**: the orchestrator only remembers applied event ids,
  and a replayed snapshot is simply not newer. Harmless; the timeline wording says so.
- **The browser app has a scoped lint exception** (`eslint.config.ts`, `apps/web/src`): `fetch`, provider names
  for display, page-level state. Browser code uses `zod/mini` (35 KB bundle instead of 470 KB).
- **Never give an element `id="turnstile"`** (or any global's name): ids become `window` properties, so the
  page saw the div as the Turnstile API and never loaded it. Only showed up with real (test) keys.
- **Not cleaned up yet:** payment DOs of expired demo tenants stay in storage (small; simulators and KV
  records do expire).
