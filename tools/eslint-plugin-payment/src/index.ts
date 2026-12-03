/**
 * Repo-specific lint rules. Each rule encodes a payment invariant from AGENTS.md so an agent that
 * "takes the shortest path that compiles" is stopped by a precise error, not by a review comment.
 */
import type { TSESLint } from '@typescript-eslint/utils';
import { boundedInput } from './rules/bounded-input.ts';
import { boundedStorage } from './rules/bounded-storage.ts';
import { importsFirst } from './rules/imports-first.ts';
import { noModuleState } from './rules/no-module-state.ts';
import { noNumberMoney } from './rules/no-number-money.ts';
import { noProviderBranching } from './rules/no-provider-branching.ts';

export const plugin: TSESLint.FlatConfig.Plugin = {
  meta: { name: '@payment/eslint-plugin' },
  rules: {
    'bounded-input': boundedInput,
    'bounded-storage': boundedStorage,
    'imports-first': importsFirst,
    'no-module-state': noModuleState,
    'no-number-money': noNumberMoney,
    'no-provider-branching': noProviderBranching,
  },
};
