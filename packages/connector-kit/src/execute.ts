import type { Outcome } from '@payment/core';
import type { HttpTransport } from './transport.ts';
import type { ConnectorContext, FlowSpec } from './types.ts';

/**
 * Run one flow: build, send, classify. Transport failures are classified here, uniformly for every connector.
 * `timeoutMs` is required: the caller derives it from its request deadline, so no call can outlive the request.
 */
export async function runFlow<In, Out>(
  flow: FlowSpec<In, Out>,
  input: In,
  ctx: ConnectorContext,
  transport: HttpTransport,
  timeoutMs: number,
): Promise<Outcome<Out>> {
  const request = flow.build(input, ctx);
  if (!request.ok) {
    return { kind: 'rejected', type: 'configuration', providerCode: null, message: request.error.kind };
  }
  const sent = await transport.send(request.value, timeoutMs);
  switch (sent.kind) {
    case 'not_sent':
      return { kind: 'retryable', rateLimited: false, retryAfterMs: null, message: sent.message };
    case 'no_response':
      return { kind: 'ambiguous', message: sent.message };
    case 'response':
      return flow.parse(sent.response, input);
  }
}
