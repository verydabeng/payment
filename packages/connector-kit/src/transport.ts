import type { HttpRequest, HttpResponse } from './types.ts';

/**
 * Result of putting a request on the wire. The distinction drives retry/failover safety:
 * - `not_sent`: provably never reached the provider (bad URL, DNS failure before connect).
 * - `no_response`: may have reached the provider (timeout, reset, any fetch failure). Ambiguous.
 */
export type TransportResult =
  | { readonly kind: 'response'; readonly response: HttpResponse }
  | { readonly kind: 'not_sent'; readonly message: string }
  | { readonly kind: 'no_response'; readonly message: string };

export interface HttpTransport {
  send(request: HttpRequest, timeoutMs: number): Promise<TransportResult>;
}

/** The only place in the repo allowed to call `fetch` (lint-enforced). */
export class FetchTransport implements HttpTransport {
  async send(request: HttpRequest, timeoutMs: number): Promise<TransportResult> {
    if (!URL.canParse(request.url)) return { kind: 'not_sent', message: 'invalid URL' };
    try {
      const res = await fetch(request.url, {
        method: request.method,
        headers: request.headers,
        body: request.body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      const headers: Record<string, string> = {};
      res.headers.forEach((value, name) => {
        headers[name.toLowerCase()] = value;
      });
      return { kind: 'response', response: { status: res.status, headers, body: await res.text() } };
    } catch (e) {
      // fetch can't tell "never connected" from "connection dropped after sending": treat as ambiguous.
      return { kind: 'no_response', message: e instanceof Error ? e.name : 'fetch failed' };
    }
  }
}
