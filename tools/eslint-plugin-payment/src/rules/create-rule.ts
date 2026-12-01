import { ESLintUtils } from '@typescript-eslint/utils';

export const createRule = ESLintUtils.RuleCreator(
  (name) => `https://github.com/local/payment/blob/main/tools/eslint-plugin-payment/src/rules/${name}.ts`,
);
