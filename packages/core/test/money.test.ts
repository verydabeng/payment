import { describe, expect, it } from 'vitest';
import fc from 'fast-check';
import { add, format, minorUnitExponent, money, parseCurrency, parseMajor, subtract } from '@payment/core';
import { errorOf, unwrap, usd, USD, EUR } from './helpers.ts';

describe('money', () => {
  it('uses ISO 4217 minor-unit exponents', () => {
    expect(minorUnitExponent(unwrap(parseCurrency('usd')))).toBe(2);
    expect(minorUnitExponent(unwrap(parseCurrency('JPY')))).toBe(0);
    expect(minorUnitExponent(unwrap(parseCurrency('KWD')))).toBe(3);
  });

  it('rejects unknown currencies', () => {
    expect(errorOf(parseCurrency('XYZ')).kind).toBe('unknown_currency');
    expect(errorOf(parseCurrency('US')).kind).toBe('unknown_currency');
  });

  it('parses major units strictly', () => {
    expect(unwrap(parseMajor('12.34', 'USD')).minor).toBe(1234n);
    expect(unwrap(parseMajor('500', 'JPY')).minor).toBe(500n);
    expect(unwrap(parseMajor('1.230', 'USD')).minor).toBe(123n);
    expect(errorOf(parseMajor('1.5', 'JPY')).kind).toBe('too_many_decimals');
    expect(errorOf(parseMajor('1.234', 'USD')).kind).toBe('too_many_decimals');
    expect(errorOf(parseMajor('-1', 'USD')).kind).toBe('not_a_number');
  });

  it('refuses negatives and mixed currencies', () => {
    expect(errorOf(money(-1n, USD)).kind).toBe('negative_amount');
    expect(errorOf(subtract(usd(1n), usd(2n))).kind).toBe('negative_amount');
    expect(errorOf(add(usd(1n), unwrap(money(1n, EUR)))).kind).toBe('currency_mismatch');
  });

  it('formats in major units', () => {
    expect(format(usd(1234n))).toBe('12.34 USD');
    expect(format(usd(5n))).toBe('0.05 USD');
    expect(format(unwrap(money(1234n, unwrap(parseCurrency('KWD')))))).toBe('1.234 KWD');
  });

  it('format and parseMajor round-trip (property)', () => {
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: 10n ** 15n }), (minor) => {
        const [major = ''] = format(usd(minor)).split(' ');
        expect(unwrap(parseMajor(major, 'USD')).minor).toBe(minor);
      }),
    );
  });
});
