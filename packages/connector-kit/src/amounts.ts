import { err, money, ok, parseCurrency, type Money, type Result } from '@payment/core';

/** Providers take JSON numbers for minor units. Refuse anything a JS number can't hold exactly. */
export function minorAsNumber(m: Money): Result<number, string> {
  return m.minor <= BigInt(Number.MAX_SAFE_INTEGER)
    ? ok(Number(m.minor))
    : err('amount exceeds provider precision');
}

/** Parse a provider amount (minor-unit integer) + currency (any case) into Money. */
export function moneyFromProvider(minor: number, currency: string): Result<Money, string> {
  if (!Number.isSafeInteger(minor)) return err(`not an integer amount: ${String(minor)}`);
  const ccy = parseCurrency(currency);
  if (!ccy.ok) return err(`unknown currency: ${currency}`);
  const m = money(BigInt(minor), ccy.value);
  return m.ok ? m : err(`negative amount: ${String(minor)}`);
}
