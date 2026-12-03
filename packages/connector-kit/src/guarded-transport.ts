import type { HttpRequest } from './types.ts';
import type { HttpTransport, TransportResult } from './transport.ts';

/** Per provider host: when to stop calling it, and how many calls may be in flight at once. */
export interface GuardPolicy {
  /** Consecutive failures (no response, 5xx, 429) that open the circuit. */
  readonly failureThreshold: number;
  /** How long an open circuit refuses calls before one probe is let through. */
  readonly openMs: number;
  /** Calls in flight per host; more are refused (bulkhead), so one slow provider can't take every connection. */
  readonly maxInFlight: number;
}

export const DEFAULT_GUARD: GuardPolicy = { failureThreshold: 5, openMs: 30_000, maxInFlight: 64 };

/** One provider call, for metrics: host, outcome (HTTP status or transport kind), wall time. */
export interface CallObservation {
  readonly host: string;
  readonly outcome: string;
  readonly ms: number;
  readonly refused: boolean;
}

interface HostState {
  readonly failures: number;
  readonly openUntil: number;
  readonly probing: boolean;
  readonly inFlight: number;
}

const CLOSED: HostState = { failures: 0, openUntil: 0, probing: false, inFlight: 0 };

/**
 * Circuit breaker and concurrency limit per provider host, in front of a real transport. A refused
 * call answers `not_sent`, which is TRUE (nothing reached the provider), so the orchestrator may fail
 * over to the next provider or leave the work to the alarm. Never refuses on `response` 4xx: those
 * are the caller's problem, not the provider's health.
 *
 * State is per instance; share one instance per isolate (`memoizeByObject`). Bounded: one entry per
 * provider host, and hosts come from connector config.
 */
export class GuardedTransport implements HttpTransport {
  readonly #hosts = new Map<string, HostState>();

  constructor(
    private readonly inner: HttpTransport,
    private readonly policy: GuardPolicy,
    private readonly now: () => number,
    private readonly observe: (o: CallObservation) => void = () => undefined,
  ) {}

  async send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    const host = URL.canParse(request.url) ? new URL(request.url).host : '';
    const start = this.now();
    const s = this.#hosts.get(host) ?? CLOSED;
    const halfOpen = s.failures >= this.policy.failureThreshold;
    const refusal =
      s.openUntil > start
        ? 'circuit open'
        : halfOpen && s.probing
          ? 'circuit half-open, probe in flight'
          : s.inFlight >= this.policy.maxInFlight
            ? 'provider concurrency limit'
            : null;
    if (refusal !== null) {
      this.observe({ host, outcome: 'refused', ms: 0, refused: true });
      return { kind: 'not_sent', message: refusal };
    }
    this.#set(host, (x) => ({ ...x, inFlight: x.inFlight + 1, probing: x.probing || halfOpen }));
    const result = await this.inner.send(request, timeoutMs).finally(() => {
      this.#set(host, (x) => ({ ...x, inFlight: x.inFlight - 1, probing: halfOpen ? false : x.probing }));
    });
    const end = this.now();
    this.#set(host, (x) => {
      if (!isFailure(result)) return { ...x, failures: 0, openUntil: 0 };
      const failures = x.failures + 1;
      return failures >= this.policy.failureThreshold
        ? { ...x, failures, openUntil: end + this.policy.openMs }
        : { ...x, failures };
    });
    this.observe({ host, outcome: outcomeOf(result), ms: end - start, refused: false });
    return result;
  }

  #set(host: string, change: (s: HostState) => HostState): void {
    this.#hosts.set(host, change(this.#hosts.get(host) ?? CLOSED));
  }
}

function isFailure(r: TransportResult): boolean {
  switch (r.kind) {
    case 'response':
      return r.response.status >= 500 || r.response.status === 429;
    case 'not_sent':
    case 'no_response':
      return true;
  }
}

function outcomeOf(r: TransportResult): string {
  switch (r.kind) {
    case 'response':
      return String(r.response.status);
    case 'not_sent':
    case 'no_response':
      return r.kind;
  }
}
