# ADR 0004 — Agentic commerce: letting consumer shopping agents pay, under policy

- Status: Accepted (design); built in milestone "7b"
- Date: 2026-12-01

## Context

AI shopping agents will buy on behalf of consumers from our tenants (merchants). Several competing protocols are emerging, all still young:

- **ACP — Agentic Commerce Protocol** (OpenAI + Stripe; Adyen, Checkout.com, Worldpay implementing). The agent platform calls the merchant's checkout endpoints. Payment credentials are passed as a **delegated payment token** limited by an `allowance` with `reason=one_time`, `max_amount`, `currency`, `merchant_id`, `checkout_session_id` and `expires_at`. Spec versions are dated, e.g. `2026-04-17`. [spec](https://developers.openai.com/commerce/specs/payment) · [Adyen](https://docs.adyen.com/online-payments/agentic-commerce/delegated-payment-spec)
- **AP2 — Agent Payments Protocol** (Google, A2A extension). Uses cryptographically signed **mandates**:
  - _Intent Mandate_: what the user asked for and the limits, for human-not-present purchases.
  - _Cart Mandate_: the exact items and price the user approved, for human-present purchases.
  - _Payment Mandate_: a minimal credential attached to the authorization so the network and issuer know an agent was involved.
    [spec](https://ap2-protocol.org/)
- **Agent identity**: card-network schemes (Visa Intelligent Commerce / Trusted Agent Protocol, Mastercard Agent Pay) and Cloudflare's _Web Bot Auth_ sign agent requests with **HTTP Message Signatures (RFC 9421)**.

This is the same problem we solved for PSPs: several incompatible standards, which we want to absorb behind one canonical model.

## Who is who

```
Consumer ──delegates──▶ Shopping agent (agent platform) ──calls──▶ Our platform (on behalf of Tenant/merchant) ──▶ PSP
            mandate / allowance           signed request                  policy + mandate check        Stripe/CKO/Square
```

We are the **merchant-side orchestrator**. We never trust the agent blindly. Every agent payment must be backed by verifiable consumer consent (a mandate) **and** fall within the tenant's policy.

## Decision

### 1. Canonical `Mandate` with one protocol adapter per standard

The same ports-and-adapters pattern as PSPs ([ADR 0001](0001-canonical-payment-model.md)):

```kotlin
data class Mandate(
  val id: MandateId, val tenantId: TenantId, val agent: AgentPrincipalId,
  val protocol: String,                // "acp" | "ap2" | ...
  val presence: HumanPresence,         // PRESENT (cart approved) | NOT_PRESENT (intent only)
  val maxAmount: Money, val usage: Usage /* ONE_TIME | MULTI(maxUses) */,
  val merchantScope: TenantId, val checkoutRef: String?, val cartHash: String?,
  val notBefore: Instant, val expiresAt: Instant,
  val consumedAmount: Money, val status: MandateStatus /* ACTIVE | CONSUMED | REVOKED | EXPIRED */,
  val evidence: ByteArray              // original signed artefact, kept for disputes
)
interface MandateProtocolAdapter {      // AcpAdapter, Ap2Adapter, ...
  fun parseAndVerify(request: InboundAgentRequest): Mandate
}
```

### 2. Controls, in the order a request goes through them

| #   | Control                                   | What it does                                                                                                                                                                                                                                                                                                                      |
| --- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Agent identity**                        | Agents are registered per tenant as an `AgentPrincipal` with an allowlist, public keys / JWKS URL, and status. Requests are verified with **RFC 9421 HTTP Message Signatures**, which is the Web Bot Auth / network-scheme direction. Agent keys rotate like other keys (ADR 0003): several keys active at once, overlap, revoke. |
| 2   | **Mandate verification**                  | Check the signature, expiry, merchant scope, and that the checkout session and cart hash match the request. **Amount ≤ remaining allowance.** Single-use mandates are consumed atomically (row lock plus a uniqueness constraint) so two concurrent agents can't both spend one mandate.                                          |
| 3   | **Tenant agent policy**                   | Per-transaction max, daily/velocity limits per consumer, per agent and per tenant, allowed currencies and categories, plus a human-not-present cap.                                                                                                                                                                               |
| 4   | **Step-up instead of reject**             | When policy is exceeded, the result is `REQUIRES_ACTION(approval)`. The consumer must approve a Cart Mandate (human-present), or we return a 3DS challenge. This reuses the canonical `REQUIRES_ACTION` state and `CustomerAction`.                                                                                               |
| 5   | **PSP signalling**                        | When a provider supports agent indicators or network agent tokens, the adapter sends them. This is declared as a `ProviderCapabilities.agentIndicators` flag.                                                                                                                                                                     |
| 6   | **Kill switches**                         | Revoke one mandate, suspend an agent, or turn agentic payments off for a tenant. Each takes effect at once, because there is no caching beyond a short TTL.                                                                                                                                                                       |
| 7   | **Money only flows back to the consumer** | Agents may _request_ refunds within policy. Refunds always go to the original instrument and never to an agent-supplied destination.                                                                                                                                                                                              |
| 8   | **Evidence & audit**                      | Each payment links to its mandate id. The original signed artefacts and the agent's request signature are stored as dispute evidence, and every decision goes to `audit_log`.                                                                                                                                                     |
| 9   | **Abuse controls**                        | Rate limits per agent, card-testing heuristics (many small declines in a row), and a mandatory idempotency key on every agent call.                                                                                                                                                                                               |

### 3. Interfaces exposed to agents

- **MCP server** (`/mcp`, streamable HTTP) with tools: `create_checkout`, `get_checkout`, `complete_checkout(mandate)`, `get_payment`, `request_refund`. Tool inputs and outputs use canonical types. Auth is an agent key plus an RFC 9421 signature.
- **ACP endpoints** (`/acp/checkout_sessions…`, `/acp/delegate_payment`): the ACP adapter maps them onto the same use cases.
- **AP2**: added later as another `MandateProtocolAdapter`, without changing the core.

## Consequences

- The policy engine and the mandate ledger are plain domain code in core, so they can be unit-tested like the state machine.
- The protocols are young and change by date-versioned spec. Each protocol adapter has to pin and test a spec version.
- Agents never see PSP credentials or raw card data. They only handle mandates and tokens, which keeps us out of extra PCI scope.
