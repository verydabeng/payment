import type { PaymentObject } from './payment-object.ts';

export interface Env {
  readonly PAYMENTS: DurableObjectNamespace<PaymentObject>;
  readonly INDEX: KVNamespace;
  readonly ROUTING: string;
  readonly PUBLIC_ORIGIN?: string;
  readonly API_KEY_PEPPER?: string;
  readonly BOOTSTRAP_API_KEYS?: string;
  // plus convention-named provider vars, read via config.ts envString
}
