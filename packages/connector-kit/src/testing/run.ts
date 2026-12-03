import type { Outcome } from '@payment/core';
import { runFlow } from '../execute.ts';
import type { HttpTransport } from '../transport.ts';
import type { ConnectorContext, FlowSpec } from '../types.ts';

/** `runFlow` with a fixed timeout, for tests whose transports never block. */
export const runTestFlow = <In, Out>(
  flow: FlowSpec<In, Out>,
  input: In,
  ctx: ConnectorContext,
  transport: HttpTransport,
): Promise<Outcome<Out>> => runFlow(flow, input, ctx, transport, 1_000);
