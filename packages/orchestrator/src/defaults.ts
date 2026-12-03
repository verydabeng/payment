import type { Limits, RecoveryPolicy } from './ports.ts';

/**
 * Production defaults (ADR 0006). A request never spends more than `budgetMs` on providers; anything
 * longer is the payment alarm's job. `baseDelayMs` must exceed `budgetMs` (checked by the Orchestrator),
 * so an alarm never fires while the request that scheduled it is still running.
 */
export const DEFAULT_LIMITS: Limits = { budgetMs: 10_000, callTimeoutMs: 8_000, minCallMs: 500 };

/** 30 s, 60 s, ... capped at 1 h; flagged for review after 12 unresolved wake-ups (about 6 h). */
export const DEFAULT_RECOVERY: RecoveryPolicy = {
  baseDelayMs: 30_000,
  maxDelayMs: 3_600_000,
  reviewAfterAttempts: 12,
};
