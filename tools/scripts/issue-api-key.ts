/**
 * Issue a tenant API key (ADR 0003 §2). Prints the plaintext ONCE; only the hash record is stored.
 *   API_KEY_PEPPER=… pnpm keys:issue <tenant_id> [test|live]
 * Without API_KEY_PEPPER a new pepper is generated and printed (put it in .dev.vars / wrangler secret).
 */
import { parseTenantId, SecretValue } from '@payment/core';
import { issueApiKey, randomBase62 } from '@payment/security';

const [tenantArg = 'tenant_dev', envArg = 'test'] = process.argv.slice(2);
const tenant = parseTenantId(tenantArg);
if (!tenant.ok || (envArg !== 'test' && envArg !== 'live')) {
  process.stderr.write('usage: pnpm keys:issue <tenant_id> [test|live]\n');
  process.exit(2);
}
const pepperRaw = process.env['API_KEY_PEPPER'] ?? randomBase62(43);
const { plaintext, record } = await issueApiKey(new SecretValue(pepperRaw), tenant.value, envArg, [
  'payments',
]);
const out = [
  process.env['API_KEY_PEPPER'] === undefined
    ? `API_KEY_PEPPER=${pepperRaw}`
    : '# API_KEY_PEPPER: using the one from env',
  `BOOTSTRAP_API_KEYS='${JSON.stringify([record])}'`,
  '',
  `# Your API key (shown once, not stored anywhere): ${plaintext.reveal()}`,
];
process.stdout.write(out.join('\n') + '\n');
