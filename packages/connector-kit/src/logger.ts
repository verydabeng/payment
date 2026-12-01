/**
 * The only logger (`no-console` is enforced elsewhere). Every string that reaches the sink passes
 * through `redact`, so a secret that slips into a message or field is masked (ADR 0003 §6).
 */
export type LogLevel = 'debug' | 'info' | 'warn' | 'error';
export type LogFields = Readonly<Record<string, string | number | boolean | null>>;

export interface Logger {
  log(level: LogLevel, message: string, fields?: LogFields): void;
}

const PATTERNS: readonly RegExp[] = [
  /\b(sk|rk)_(test|live)_[0-9A-Za-z]+/g, // Stripe secret / restricted keys
  /\bsk_sbox_[0-9A-Za-z_-]+/g, // Checkout.com sandbox secret
  /\bwhsec_[0-9A-Za-z]+/g, // Stripe webhook secret
  /\bpk_(test|live)_[0-9A-Za-z]{16}_[0-9A-Za-z]+/g, // our own tenant API keys
  /\bEAAA[0-9A-Za-z_-]{20,}/g, // Square access tokens
  /\b(Bearer|Basic)\s+[^\s"',]+/gi,
];

export function redact(text: string): string {
  return PATTERNS.reduce((acc, re) => acc.replace(re, (m) => `${m.slice(0, 7)}***`), text);
}

export function createLogger(sink: (line: string) => void, base: LogFields = {}): Logger {
  return {
    log(level, message, fields = {}) {
      const line = JSON.stringify({ level, message, ...base, ...fields });
      sink(redact(line));
    },
  };
}

/** Structured JSON to the platform console (Workers Logs / stdout). */
export const consoleLogger: Logger = createLogger((line) => {
  // the single sanctioned console call (allowed in eslint.config.ts)
  console.log(line);
});
