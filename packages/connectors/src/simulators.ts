import { CheckoutSimulator } from './checkout/simulator.ts';
import type { ProviderSimulator } from './simulator.ts';
import { SquareSimulator } from './square/simulator.ts';
import { StripeSimulator } from './stripe/simulator.ts';

const FACTORIES: Readonly<Record<string, (instance: string) => ProviderSimulator>> = {
  'api.stripe.sim': (i) => new StripeSimulator(i),
  'api.checkout.sim': (i) => new CheckoutSimulator(i),
  'connect.square.sim': (i) => new SquareSimulator(i),
};

/** The `*.sim` hosts with a simulator. Set `<ID>_BASE_URL=https://<host>` to use one. */
export const SIMULATOR_HOSTS: readonly string[] = Object.keys(FACTORIES);

/** A fresh simulator for a `*.sim` host, or null when the host is not simulated. See ProviderSimulator for `instance`. */
export function simulatorFor(host: string, instance = ''): ProviderSimulator | null {
  return FACTORIES[host]?.(instance) ?? null;
}
