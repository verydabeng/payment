import { err, ok, type Result } from '@payment/core';
import type { ConnectorContext, ConnectorError } from './types.ts';

export function secret(ctx: ConnectorContext, name: string): Result<string, ConnectorError> {
  const value = ctx.secrets[name];
  return value === undefined ? err({ kind: 'missing_secret', name }) : ok(value.reveal());
}

export function setting(ctx: ConnectorContext, name: string): Result<string, ConnectorError> {
  const value = ctx.settings[name];
  return value === undefined || value === '' ? err({ kind: 'missing_setting', name }) : ok(value);
}
