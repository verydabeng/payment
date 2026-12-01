// expect-lint: payment/imports-first
export const a = 1;
import { canFailover } from './clean.ts';
export const c = canFailover;
