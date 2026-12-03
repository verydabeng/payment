---
name: add-connector
description: Add a new payment provider connector (e.g. Adyen, Braintree) behind the canonical model. Use when integrating any new PSP/acquirer. Spec analysis first, then one folder + one registry line + a contract test.
---

# Add a connector

A connector translates one provider to the canonical model in `@payment/core`. It must **not** touch core, the gateway, or other connectors. If you find yourself needing to, the canonical model is missing a concept: stop and raise it (ADR), don't special-case.

## 1. Spec analysis (no code)

Copy the structure of `docs/providers/stripe.md` into `docs/providers/<id>.md`, citing official docs for every claim. Answer especially:

- How is a **decline** signalled (HTTP code? field?), and how is **3DS** signalled?
- Idempotency: header or body, max length, which responses are cached, retention?
- Which post-auth operations are **async** (202 + webhook)?
- Webhook signature: what is signed (body? timestamp? URL?), encoding, replay window.
  Add a column to `docs/providers/comparison.md`. Mark anything unverified with ⚠️.

## 2. Folder

```
packages/connectors/src/<id>/
  schemas.ts    zod schemas for ONLY the fields you read (never trust provider JSON without one)
  mapping.ts    provider status/decline codes -> canonical (PaymentStatus, DeclineReason, Outcome)
  connector.ts  `export const <id>: Connector` — capabilities, six flows (build/parse), webhooks.verify
  index.ts      re-export
```

Copy `src/stripe/` as the template. Rules you'll otherwise trip on (all lint-enforced):

- Money: never `number`; use `minorAsNumber(money)` when building, `moneyFromProvider(n, ccy)` when parsing.
- JSON: `parseJson(text, Schema)` only. No `JSON.parse`, no `as`.
- HTTP: you never call fetch. `build` returns an `HttpRequest`; `parse` classifies an `HttpResponse`.
- Secrets/settings: `secret(ctx, 'name')` / `setting(ctx, 'name')`; declare the names in `config`.
- Idempotency key: authorize uses `input.attemptId`; others use `input.idempotencyKey`.
- Webhook signatures: check every active secret with `anySecretMatches` (parallel, no early exit); no `await` in a loop.

## 3. Classification (the part that matters)

In each `parse`, decide the `Outcome` deliberately:

| Situation                                                                                                                                                                                                                                                                        | Outcome                                                                 |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------- |
| operation happened                                                                                                                                                                                                                                                               | `success`                                                               |
| accepted, result comes later (202)                                                                                                                                                                                                                                               | `pending` (status `capture_pending` / `void_pending`)                   |
| customer must act (3DS)                                                                                                                                                                                                                                                          | `action_required`                                                       |
| issuer said no                                                                                                                                                                                                                                                                   | `declined` with a canonical `DeclineReason` (use `declineKind(reason)`) |
| our request was wrong / bad key                                                                                                                                                                                                                                                  | `rejected`                                                              |
| provably not executed, try again                                                                                                                                                                                                                                                 | `retryable`                                                             |
| **might have executed** (5xx, garbled 2xx)                                                                                                                                                                                                                                       | `ambiguous` — when unsure, choose this                                  |
| **Webhooks:** map the event's object _state_ to a `ProviderSnapshot`. If an event only describes a delta (one capture action, not cumulative totals), return `resyncRef: <provider payment ref>` instead; merging deltas silently corrupts amounts. Checkout.com is the example. |

Use `classifyUnexpected(res)` for anything you don't recognise and `unparseable(reason)` for 2xx bodies that fail the schema. |

## 4. Register + declare capabilities

Add one line to `packages/connectors/src/registry.ts`. Capabilities (`partialCapture`, `asyncPostAuthOperations`, …) are how the orchestrator adapts; never branch on provider id outside your folder (lint-enforced).

Two capabilities drive crash recovery (ADR 0006); take them from the provider's docs and cite the source:

- `idempotencyWindowMs`: how long the provider remembers an idempotency key. Recovery never resends past it (it would execute twice) and flags the payment for review instead. If undocumented, assume 24 h, mark it ⚠️ and verify in sandbox.
- `authorizationWindowMs`: how long an authorization stays capturable. The payment wakes then to sync its expiry.

## 5. Contract test = definition of done

`packages/connectors/test/<id>.contract.test.ts` calling `runConnectorContract({...})` with fixtures taken from the provider's docs or a sandbox run (cite source). Add `<id>.test.ts` for provider-specific behaviour (signature quirks, request encoding). `registry.test.ts` fails until the folder, registry entry and contract test all exist.

## 6. Prove it

`pnpm verify`, then (when sandbox keys exist in `.env`) the sandbox smoke test. Commit: `feat(connectors): Add <Name> connector passing the contract suite`. If the playbook was wrong or incomplete, fix this file in the same change and write a brain note.
