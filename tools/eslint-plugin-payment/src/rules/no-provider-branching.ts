import { AST_NODE_TYPES, type TSESTree } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

type Options = [{ providerIds: string[] }];

/**
 * ADR 0001 §5: behaviour differences between providers are declared as ProviderCapabilities.
 * Outside a connector's own folder, code must never branch on a provider id string.
 */
export const noProviderBranching = createRule<Options, 'providerBranch'>({
  name: 'no-provider-branching',
  meta: {
    type: 'problem',
    docs: { description: 'Disallow branching on provider id literals outside connectors' },
    messages: {
      providerBranch:
        "Branching on provider '{{id}}'. Declare the difference in the connector's `capabilities` and branch on that (see docs/adr/0001).",
    },
    defaultOptions: [{ providerIds: [] }],
    schema: [
      {
        type: 'object',
        properties: { providerIds: { type: 'array', items: { type: 'string' } } },
        additionalProperties: false,
      },
    ],
  },
  create(context, [{ providerIds }]) {
    const ids = new Set(providerIds);
    const literalId = (node: TSESTree.Node | null): string | undefined =>
      node?.type === AST_NODE_TYPES.Literal && typeof node.value === 'string' && ids.has(node.value)
        ? node.value
        : undefined;
    return {
      BinaryExpression(node) {
        if (!['===', '!==', '==', '!='].includes(node.operator)) return;
        const id = literalId(node.left) ?? literalId(node.right);
        if (id) context.report({ node, messageId: 'providerBranch', data: { id } });
      },
      SwitchCase(node) {
        const id = literalId(node.test);
        if (id) context.report({ node, messageId: 'providerBranch', data: { id } });
      },
    };
  },
});
