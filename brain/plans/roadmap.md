# Roadmap

1. ✅ Spec analysis + ADRs 0001-0004 (`docs/`)
2. ⏳ Foundation: strict TS workspace, guardrails with fixtures, rule table, hooks, CI, brain, skills
3. Core: Money, ids, status + state machine, Outcome, Payment aggregate (port from the earlier Kotlin design) + TLA+ model of the lifecycle
4. connector-kit: flow-based connector interface (Hyperswitch-style authorize/sync/capture/void/refund/refund-sync), HttpTransport, contract-test kit, `new:connector` generator, `verify-payment` skill
5. Stripe end to end by hand on Cloudflare Workers (Durable Object per payment, Queues for webhooks)
6. Checkout.com + Square added **by an agent using only the add-connector playbook**: the test of the repo. Where it stumbles, fix the repo (`/correct`)
7. Security + tenancy (ADR 0002/0003), agentic commerce + MCP (ADR 0004), deploy to Cloudflare
