/**
 * Repo-specific lint rules. Each rule encodes a payment invariant from AGENTS.md so an agent that
 * "takes the shortest path that compiles" is stopped by a precise error, not by a review comment.
 */
import type { TSESLint } from '@typescript-eslint/utils';
import { importsFirst } from './rules/imports-first.ts';
import { noNumberMoney } from './rules/no-number-money.ts';
import { noProviderBranching } from './rules/no-provider-branching.ts';

export const plugin: TSESLint.FlatConfig.Plugin = {
  meta: { name: '@payment/eslint-plugin' },
  rules: {
    'imports-first': importsFirst,
    'no-number-money': noNumberMoney,
    'no-provider-branching': noProviderBranching,
  },
};
