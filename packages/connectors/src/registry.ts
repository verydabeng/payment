import type { Connector } from '@payment/connector-kit';
import { checkout } from './checkout/index.ts';
import { square } from './square/index.ts';
import { stripe } from './stripe/index.ts';

/**
 * Every connector, keyed by id. Adding a provider = one folder under src/ + one line here.
 * `test/registry.test.ts` fails if a folder exists without an entry (or vice versa).
 */
export const CONNECTORS: readonly Connector[] = [stripe, checkout, square];

export function connectorById(id: string): Connector | null {
  return CONNECTORS.find((c) => c.id === id) ?? null;
}
