import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { money, parseCurrency, parsePaymentId, parseTenantId } from '@payment/core';
import { parseJson } from '@payment/connector-kit';
import { CONNECTORS } from '@payment/connectors';
import { Orchestrator } from '@payment/orchestrator';
import { testDeps } from '@payment/orchestrator/testing';
import { contextFromEnv } from '../src/config.ts';
import { accountsFromEnv, routingFromEnv, RuntimeTransport } from '../src/runtime.ts';

function must<T>(r: { ok: true; value: T } | { ok: false; error: unknown }): T {
  if (!r.ok) throw new Error(JSON.stringify(r.error));
  return r.value;
}

/** The vars the Worker is deployed with: full-line `//` comments stripped from wrangler.jsonc. */
function deployedVars(): Record<string, string> {
  const text = readFileSync(new URL('../wrangler.jsonc', import.meta.url), 'utf8')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n')
    .replace(/,(\s*[}\]])/g, '$1');
  return must(parseJson(text, z.object({ vars: z.record(z.string(), z.string()) }))).vars;
}

const env = deployedVars();

function orchestrator(maxAttempts: 1 | 2 = 2): Orchestrator {
  return new Orchestrator(
    testDeps(
      {
        connectors: CONNECTORS,
        accounts: accountsFromEnv(env),
        transport: new RuntimeTransport(),
        routing: () => routingFromEnv(env['ROUTING'] ?? ''),
      },
      { retry: { maxAttempts, baseDelayMs: 1, sleep: () => Promise.resolve() } },
    ),
  );
}

let n = 0;
function authorize(o: Orchestrator, tokens: Readonly<Record<string, string>>) {
  n += 1;
  return o.authorize({
    paymentId: must(parsePaymentId(`pay_sim_${String(n)}`)),
    tenantId: must(parseTenantId('tenant_demo')),
    amount: must(money(2500n, must(parseCurrency('USD')))),
    captureMode: 'manual',
    merchantReference: `order-${String(n)}`,
    tokens,
    returnUrl: null,
    requestHash: `h${String(n)}`,
  });
}

const ALL_APPROVE = { stripe: 'pm_card_visa', checkout: 'tok_sim_approve', square: 'cnon:card-nonce-ok' };

describe('deployed config: simulated providers only', () => {
  it('every connector is routed and resolves to a keyless *.sim simulator', () => {
    expect(
      routingFromEnv(env['ROUTING'] ?? '')
        .map(String)
        .sort(),
    ).toEqual(CONNECTORS.map((c) => String(c.id)).sort());
    for (const c of CONNECTORS)
      expect(contextFromEnv(env, c)?.baseUrl, c.id).toMatch(/^https:\/\/[a-z.]+\.sim$/);
  });

  it('authorizes on the first provider when it is healthy', async () => {
    const p = must(await authorize(orchestrator(), ALL_APPROVE));
    expect(p).toMatchObject({ status: 'authorized', provider: 'stripe' });
  });

  it('fails over past providers that provably never got the request', async () => {
    const p = must(
      await authorize(orchestrator(), {
        ...ALL_APPROVE,
        stripe: 'pm_sim_unreachable',
        checkout: 'tok_sim_unreachable',
      }),
    );
    expect(p).toMatchObject({ status: 'authorized', provider: 'square' });
    expect(p.providerRef).toMatch(/^sq_sim_/);
  });

  it('never fails over after an ambiguous outcome; reconciliation resolves it on the same provider', async () => {
    const o = orchestrator(1); // no in-request retry: the lost response stays ambiguous
    const p = must(await authorize(o, { ...ALL_APPROVE, stripe: 'pm_sim_timeout_after_processing' }));
    expect(p).toMatchObject({ status: 'unknown', provider: 'stripe' });
    // Reconciliation resends under the same attempt key; the simulator replays what it processed.
    expect(must(await o.reconcile(p.id))).toMatchObject({ status: 'authorized', provider: 'stripe' });
  });

  it('a decline is final: no failover to the next provider', async () => {
    const p = must(
      await authorize(orchestrator(), { ...ALL_APPROVE, stripe: 'pm_card_chargeDeclinedInsufficientFunds' }),
    );
    expect(p).toMatchObject({ status: 'declined', provider: 'stripe', declineReason: 'insufficient_funds' });
  });
});
