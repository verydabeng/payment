import type { PaymentObject } from './payment-object.ts';
import type { SimulatorObject } from './sim-object.ts';

export interface Env {
  readonly PAYMENTS: DurableObjectNamespace<PaymentObject>;
  /** One per tenant per simulated provider (`<host>|<tenant>`). */
  readonly SIMULATORS: DurableObjectNamespace<SimulatorObject>;
  readonly INDEX: KVNamespace;
  readonly ROUTING: string;
  readonly PUBLIC_ORIGIN?: string;
  readonly API_KEY_PEPPER?: string;
  readonly BOOTSTRAP_API_KEYS?: string;
  /** Demo sandboxes created per client IP (rate limit binding; absent in local dev and tests). */
  readonly SESSION_LIMIT?: RateLimit;
  /** API requests per client IP. */
  readonly API_LIMIT?: RateLimit;
  /** Turnstile on demo session creation; off when unset. */
  readonly TURNSTILE_SITE_KEY?: string;
  readonly TURNSTILE_SECRET?: string;
  // plus convention-named provider vars, read via config.ts envString
}
