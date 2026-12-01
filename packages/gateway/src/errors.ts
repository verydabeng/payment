import type { OrchestratorError } from '@payment/orchestrator';

export interface ApiError {
  readonly status: number;
  readonly type: string;
  /** Describes the failure state ("payment not found"), per AGENTS.md. */
  readonly message: string;
}

export const apiError = (status: number, type: string, message: string): ApiError => ({
  status,
  type,
  message,
});

export function fromOrchestrator(e: OrchestratorError): ApiError {
  switch (e.kind) {
    case 'not_found':
      return apiError(404, 'not_found', 'payment not found');
    case 'idempotency_mismatch':
      return apiError(
        422,
        'idempotency_mismatch',
        'idempotency key already used with a different request body',
      );
    case 'no_route':
      return apiError(422, 'no_route', 'no provider available for this payment');
    case 'not_configured':
      return apiError(422, 'not_configured', `provider ${e.provider} is not configured for this tenant`);
    case 'provider_refused':
      return e.outcome.kind === 'declined'
        ? apiError(402, 'declined', `provider declined the operation (${e.outcome.reason})`)
        : apiError(502, 'provider_refused', `provider did not perform the operation (${e.outcome.kind})`);
    case 'payment':
      switch (e.error.kind) {
        case 'illegal_transition':
          return apiError(409, 'invalid_state', `payment cannot move from ${e.error.from} to ${e.error.to}`);
        case 'invalid_operation':
          return apiError(
            409,
            'invalid_state',
            `${e.error.operation} not allowed while payment is ${e.error.status}`,
          );
        case 'exceeds_available':
          return apiError(
            422,
            'amount_too_large',
            `${e.error.operation} amount exceeds the available amount`,
          );
        case 'zero_amount':
          return apiError(422, 'invalid_amount', `${e.error.operation} amount is zero`);
        case 'capability_missing':
          return apiError(422, 'unsupported', `provider lacks capability ${e.error.capability}`);
        case 'invalid_reference':
          return apiError(422, 'invalid_reference', e.error.reason);
        case 'already_pinned':
          return apiError(409, 'invalid_state', `payment is already pinned to ${e.error.provider}`);
        case 'money':
          return apiError(422, 'invalid_amount', `amount is invalid (${e.error.error.kind})`);
      }
  }
}
