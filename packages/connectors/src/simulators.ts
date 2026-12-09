import { CheckoutSimulator } from './checkout/simulator.ts';
import type { ProviderSimulator } from './simulator.ts';
import { SquareSimulator } from './square/simulator.ts';
import { StripeSimulator } from './stripe/simulator.ts';

/**
 * One fresh simulator per provider, keyed by the `*.sim` host its connector's base URL points at.
 * Set `<ID>_BASE_URL=https://<host>` to send a provider's traffic to its simulator.
 */
export function createSimulators(): ReadonlyMap<string, ProviderSimulator> {
  return new Map<string, ProviderSimulator>([
    ['api.stripe.sim', new StripeSimulator()],
    ['api.checkout.sim', new CheckoutSimulator()],
    ['connect.square.sim', new SquareSimulator()],
  ]);
}
