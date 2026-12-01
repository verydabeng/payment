import type { Brand } from './brand.ts';
import { err, ok, type Result } from './result.ts';

/** ISO 4217 alphabetic code, uppercase. */
export type CurrencyCode = Brand<string, 'CurrencyCode'>;
/** Integer amount in the currency's minor unit (ISO 4217 exponent). Never negative. */
export type MinorUnits = Brand<bigint, 'MinorUnits'>;

export interface Money {
  readonly minor: MinorUnits;
  readonly currency: CurrencyCode;
}

export type MoneyError =
  | { readonly kind: 'unknown_currency'; readonly input: string }
  | { readonly kind: 'negative_amount'; readonly input: string }
  | { readonly kind: 'too_many_decimals'; readonly input: string; readonly allowed: number }
  | { readonly kind: 'not_a_number'; readonly input: string }
  | { readonly kind: 'currency_mismatch'; readonly left: CurrencyCode; readonly right: CurrencyCode };

const KNOWN_CURRENCIES: ReadonlySet<string> = new Set(Intl.supportedValuesOf('currency'));

const isCurrencyCode = (s: string): s is CurrencyCode => KNOWN_CURRENCIES.has(s);
const isMinorUnits = (n: bigint): n is MinorUnits => n >= 0n;

export function parseCurrency(input: string): Result<CurrencyCode, MoneyError> {
  const code = input.trim().toUpperCase();
  return code.length === 3 && isCurrencyCode(code) ? ok(code) : err({ kind: 'unknown_currency', input });
}

/** ISO 4217 minor-unit exponent: USD 2, JPY 0, KWD 3. */
export function minorUnitExponent(currency: CurrencyCode): number {
  return (
    new Intl.NumberFormat('en', { style: 'currency', currency }).resolvedOptions().maximumFractionDigits ?? 2
  );
}

export function money(minor: bigint, currency: CurrencyCode): Result<Money, MoneyError> {
  return isMinorUnits(minor)
    ? ok({ minor, currency })
    : err({ kind: 'negative_amount', input: minor.toString() });
}

export function zero(currency: CurrencyCode): Money {
  const z = 0n;
  if (!isMinorUnits(z)) throw new Error('unreachable: zero is a valid MinorUnits');
  return { minor: z, currency };
}

/** Parse a major-unit decimal string ("12.34") strictly; rejects more decimals than ISO 4217 allows. */
export function parseMajor(amount: string, currencyInput: string): Result<Money, MoneyError> {
  const currency = parseCurrency(currencyInput);
  if (!currency.ok) return currency;
  const match = /^(\d+)(?:\.(\d+))?$/.exec(amount.trim());
  if (!match) return err({ kind: 'not_a_number', input: amount });
  const exponent = minorUnitExponent(currency.value);
  const whole = match[1] ?? '0';
  const fraction = (match[2] ?? '').replace(/0+$/, '');
  if (fraction.length > exponent) return err({ kind: 'too_many_decimals', input: amount, allowed: exponent });
  return money(BigInt(whole + fraction.padEnd(exponent, '0')), currency.value);
}

export function add(a: Money, b: Money): Result<Money, MoneyError> {
  if (a.currency !== b.currency)
    return err({ kind: 'currency_mismatch', left: a.currency, right: b.currency });
  return money(a.minor + b.minor, a.currency);
}

/** a - b; fails if the result would be negative or currencies differ. */
export function subtract(a: Money, b: Money): Result<Money, MoneyError> {
  if (a.currency !== b.currency)
    return err({ kind: 'currency_mismatch', left: a.currency, right: b.currency });
  return money(a.minor - b.minor, a.currency);
}

/** -1, 0, 1. Callers must already hold same-currency values (enforced by the aggregate). */
export function compare(a: Money, b: Money): -1 | 0 | 1 {
  if (a.minor === b.minor) return 0;
  return a.minor < b.minor ? -1 : 1;
}

export const isZero = (m: Money): boolean => m.minor === 0n;

export function format(m: Money): string {
  const exponent = minorUnitExponent(m.currency);
  const digits = m.minor.toString().padStart(exponent + 1, '0');
  const major = exponent === 0 ? digits : `${digits.slice(0, -exponent)}.${digits.slice(-exponent)}`;
  return `${major} ${m.currency}`;
}
