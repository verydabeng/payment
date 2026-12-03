import { AST_NODE_TYPES, ESLintUtils, type TSESTree } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

/** Storage types whose listing must be paged and whose KV entries must expire. */
const LISTABLE: ReadonlySet<string> = new Set(['KVNamespace', 'DurableObjectStorage', 'R2Bucket']);
const EXPIRING: ReadonlySet<string> = new Set(['KVNamespace']);

/**
 * Storage stays bounded as traffic grows: every listing names a `limit` (no unbounded scans in a
 * request), and every KV write names `expirationTtl` or `expiration` (nothing accumulates forever).
 * Type-aware: matches the receiver's declared type, whatever the variable is called.
 */
export const boundedStorage = createRule({
  name: 'bounded-storage',
  meta: {
    type: 'problem',
    docs: {
      description: 'Storage listings must be paged; KV writes must expire (type-aware)',
    },
    messages: {
      unpagedList: '`{{type}}.list()` without `limit` scans everything. Pass `{ limit, cursor }` and page.',
      eternalPut:
        '`KVNamespace.put()` without `expirationTtl`/`expiration` grows storage forever. Choose a retention.',
    },
    defaultOptions: [],
    schema: [],
  },
  create(context) {
    const services = ESLintUtils.getParserServices(context);
    const receiverType = (member: TSESTree.MemberExpression): string | null => {
      const type = services.getTypeAtLocation(member.object);
      return (type.aliasSymbol ?? type.getSymbol())?.getName() ?? null;
    };
    return {
      CallExpression(node) {
        const callee = node.callee;
        if (
          callee.type !== AST_NODE_TYPES.MemberExpression ||
          callee.property.type !== AST_NODE_TYPES.Identifier
        )
          return;
        const method = callee.property.name;
        if (method !== 'list' && method !== 'put') return;
        const type = receiverType(callee);
        if (type === null) return;
        if (method === 'list' && LISTABLE.has(type) && !hasProperty(node.arguments[0], ['limit'])) {
          context.report({ node, messageId: 'unpagedList', data: { type } });
        }
        if (
          method === 'put' &&
          EXPIRING.has(type) &&
          !hasProperty(node.arguments[2], ['expirationTtl', 'expiration'])
        ) {
          context.report({ node, messageId: 'eternalPut' });
        }
      },
    };
  },
});

/** True if the argument is an object literal (or a conditional of them) that sets one of `names`. */
function hasProperty(arg: TSESTree.CallExpressionArgument | undefined, names: readonly string[]): boolean {
  if (arg === undefined) return false;
  if (arg.type === AST_NODE_TYPES.ConditionalExpression)
    return hasProperty(arg.consequent, names) && hasProperty(arg.alternate, names);
  if (arg.type !== AST_NODE_TYPES.ObjectExpression) return false;
  return arg.properties.some(
    (p) =>
      p.type === AST_NODE_TYPES.Property &&
      p.key.type === AST_NODE_TYPES.Identifier &&
      names.includes(p.key.name),
  );
}
