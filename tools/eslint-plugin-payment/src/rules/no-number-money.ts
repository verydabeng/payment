import { AST_NODE_TYPES, type TSESTree } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

/** Names that denote a monetary amount. */
const MONEY_NAME = /(amount|price|total|fee|balance|refunded|captured|authorized)/i;

/**
 * Money is never a JS `number` (float rounding, unsafe above 2^53). Use `Money` / `MinorUnits` from @payment/core.
 * Flags `number` type annotations on money-named properties, parameters and variables.
 */
export const noNumberMoney = createRule({
  name: 'no-number-money',
  meta: {
    type: 'problem',
    docs: { description: 'Disallow `number` for monetary values' },
    messages: {
      numberMoney:
        "'{{name}}' looks like money but is typed `number`. Use `Money` or `MinorUnits` from @payment/core (integer minor units, bigint).",
    },
    defaultOptions: [],
    schema: [],
  },
  create(context) {
    function check(
      name: string,
      annotation: TSESTree.TSTypeAnnotation | undefined,
      node: TSESTree.Node,
    ): void {
      if (!annotation || !MONEY_NAME.test(name)) return;
      if (containsNumber(annotation.typeAnnotation)) {
        context.report({ node, messageId: 'numberMoney', data: { name } });
      }
    }
    return {
      TSPropertySignature(node) {
        if (node.key.type === AST_NODE_TYPES.Identifier) check(node.key.name, node.typeAnnotation, node);
      },
      PropertyDefinition(node) {
        if (node.key.type === AST_NODE_TYPES.Identifier) check(node.key.name, node.typeAnnotation, node);
      },
      Identifier(node) {
        // parameters and variable declarators carry their annotation on the identifier
        if (node.typeAnnotation) check(node.name, node.typeAnnotation, node);
      },
    };
  },
});

function containsNumber(type: TSESTree.TypeNode): boolean {
  if (type.type === AST_NODE_TYPES.TSNumberKeyword) return true;
  if (type.type === AST_NODE_TYPES.TSUnionType) return type.types.some(containsNumber);
  if (type.type === AST_NODE_TYPES.TSArrayType) return containsNumber(type.elementType);
  return false;
}
