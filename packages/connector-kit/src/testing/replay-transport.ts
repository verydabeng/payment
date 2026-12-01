import type { HttpTransport, TransportResult } from '../transport.ts';
import type { HttpRequest, HttpResponse } from '../types.ts';

/** Test transport: records requests and answers with a scripted result. */
export class ReplayTransport implements HttpTransport {
  readonly requests: HttpRequest[] = [];
  #next: TransportResult;

  constructor(next: TransportResult = { kind: 'no_response', message: 'no reply scripted' }) {
    this.#next = next;
  }

  reply(response: HttpResponse): this {
    this.#next = { kind: 'response', response };
    return this;
  }

  fail(kind: 'not_sent' | 'no_response'): this {
    this.#next = { kind, message: `simulated ${kind}` };
    return this;
  }

  send(request: HttpRequest): Promise<TransportResult> {
    this.requests.push(request);
    return Promise.resolve(this.#next);
  }
}

export const json = (status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse => ({
  status,
  headers: { 'content-type': 'application/json', ...headers },
  body: JSON.stringify(body),
});
