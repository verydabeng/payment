import { describe, expect, it } from 'vitest';
import { createLogger, redact } from '@payment/connector-kit';

describe('redacting logger', () => {
  it.each([
    'sk_test_51HxYzAbCdEf',
    'sk_sbox_abc-123_def',
    'whsec_abcdef123456',
    'pk_test_0123456789ABCDEF_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG',
    'EAAAl0ngSquareAccessTokenValue123',
    'Bearer anything.at.all',
  ])('masks %s', (secret) => {
    const out = redact(`calling with ${secret} now`);
    expect(out).not.toContain(secret);
    expect(out).toContain('***');
  });

  it('masks secrets inside structured fields', () => {
    const lines: string[] = [];
    createLogger((l) => lines.push(l)).log('error', 'provider call failed', {
      authorization: 'Bearer sk_live_abc123',
    });
    expect(lines[0]).not.toContain('sk_live_abc123');
  });
});
