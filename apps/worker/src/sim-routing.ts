import type { HttpRequest, TransportResult } from '@payment/connector-kit';
import { SIMULATOR_HOSTS, simulatorFor, type ProviderSimulator } from '@payment/connectors';

/**
 * Simulated providers are per tenant: a visitor's payments never share provider state with another
 * visitor's. The tenant travels in the simulated base URL (`https://api.stripe.sim/t/<tenant>`), so
 * connectors stay unaware of it: they append their own paths as for any base URL.
 */
const TENANT_SEGMENT = '/t/';

const hostOf = (url: string): string => (URL.canParse(url) ? new URL(url).hostname : '');

export const isSimulated = (url: string): boolean => SIMULATOR_HOSTS.includes(hostOf(url));

/** The base URL a tenant's connector context uses: tenant-scoped for simulators, unchanged otherwise. */
export const tenantScopedBase = (baseUrl: string, tenant: string): string =>
  isSimulated(baseUrl) ? `${baseUrl}${TENANT_SEGMENT}${encodeURIComponent(tenant)}` : baseUrl;

/** Simulator ids are namespaced by tenant (refs must be globally unique): short and URL-safe. */
export const simInstance = (tenant: string): string => tenant.replace(/[^A-Za-z0-9]/g, '').slice(-16);

/** One request for one tenant's simulator, with the tenant segment taken back out of the URL. */
export interface SimCall {
  readonly host: string;
  readonly tenant: string;
  readonly request: HttpRequest;
}

export function parseSimCall(request: HttpRequest): SimCall | null {
  if (!isSimulated(request.url)) return null;
  const url = new URL(request.url);
  const match = /^\/t\/([^/]+)(\/.*)?$/.exec(url.pathname);
  const tenant = match?.[1] === undefined ? '' : decodeURIComponent(match[1]);
  url.pathname = match === null ? url.pathname : (match[2] ?? '/');
  return { host: url.hostname, tenant, request: { ...request, url: url.toString() } };
}

/** Where simulated calls go: a Durable Object per tenant and provider in the Worker; in memory in tests. */
export type SimRouter = (call: SimCall) => Promise<TransportResult>;

/** Simulators held in memory (tests, and anything without the SIMULATORS binding). */
export function inMemorySimRouter(): SimRouter {
  const sims = new Map<string, ProviderSimulator>();
  return (call) => {
    const key = `${call.host}|${call.tenant}`;
    const sim = sims.get(key) ?? simulatorFor(call.host, simInstance(call.tenant));
    if (sim === null) return Promise.resolve({ kind: 'not_sent', message: 'no simulator for this host' });
    sims.set(key, sim);
    return sim.send(call.request);
  };
}
