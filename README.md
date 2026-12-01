# payment

A white-label **payment orchestration skeleton** with one canonical (ISO-aligned) payment API in front of many providers. It currently targets Stripe, Checkout.com and Square sandboxes. It's built as a system-design playground:
- idempotency
- retries and circuit breakers
- routing and failover
- async webhooks and reconciliation
- multi-tenancy
- key management and rotation

## Docs
- Provider spec analysis: [`docs/providers/`](docs/providers) ([comparison & canonical model](docs/providers/comparison.md))
- ADRs: [canonical model](docs/adr/0001-canonical-payment-model.md) · [white-label multi-tenancy](docs/adr/0002-white-label-multi-tenancy.md) · [key management & rotation](docs/adr/0003-key-management-and-rotation.md) · [agentic commerce](docs/adr/0004-agentic-commerce.md)

## Modules
| Module | What |
|---|---|
| `payment-core` | Pure Kotlin canonical model, state machine, ports (no Spring) |
| `app` | Spring Boot: REST API, persistence (Postgres + Flyway), webhooks, jobs |
| *(coming)* `payment-security`, `payment-adapter-spi`, `adapter-stripe`, `adapter-checkout`, `adapter-square` | |

## Prerequisites
- JDK 21: `brew install openjdk@21`, then `export JAVA_HOME=/opt/homebrew/opt/openjdk@21`
- Docker: Docker Desktop or Colima (`colima start`). Tests auto-detect Colima's socket.
- docker-compose: `brew install docker-compose`

## Run locally
```bash
cp .env.example .env              # fill in later; not needed for the skeleton
docker-compose up -d --wait       # Postgres 16 on :5432
./gradlew :app:bootRun            # http://localhost:8080
curl localhost:8080/actuator/health
```

## Test
```bash
./gradlew build                   # unit + integration (Testcontainers Postgres)
```

## White-label configuration
Brand-specific values all come from `platform.*` config (env `PLATFORM_*`): product name, API key prefix, webhook signature header, public base URL. See [ADR 0002](docs/adr/0002-white-label-multi-tenancy.md).
