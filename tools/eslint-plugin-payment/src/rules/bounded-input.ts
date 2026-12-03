import { AST_NODE_TYPES, type TSESTree } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

/** zod constructors whose size is unbounded unless the chain bounds it. */
const SIZED: ReadonlySet<string> = new Set(['string', 'url', 'email', 'array', 'record']);
const BOUNDS: ReadonlySet<string> = new Set(['max', 'length']);
/** The sanctioned bound for records (zod has no `.max` on records): `.refine(maxEntries(n), ...)`. */
const RECORD_BOUND = 'maxEntries';

/**
 * Every schema for untrusted input bounds its size, so the work an attacker can force per request
 * (memory, parsing, BigInt conversion, storage) is bounded. Scoped in eslint.config.ts to the code
 * that parses external input.
 */
export const boundedInput = createRule({
  name: 'bounded-input',
  meta: {
    type: 'problem',
    docs: { description: 'Untrusted-input schemas must bound strings, arrays and records' },
    messages: {
      unbounded:
        '`z.{{kind}}()` accepts unbounded input. Add `.max(n)` (or `.length(n)`); for records use `.refine(maxEntries(n), …)` and bound keys and values.',
    },
    defaultOptions: [],
    schema: [],
  },
  create(context) {
    return {
      CallExpression(node) {
        const kind = zodKind(node);
        if (kind === null) return;
        const chain = chainCalls(node);
        const bounded =
          kind === 'record'
            ? chain.some((c) => c.name === 'refine' && c.args.some(callsMaxEntries))
            : chain.some((c) => BOUNDS.has(c.name));
        if (!bounded) context.report({ node, messageId: 'unbounded', data: { kind } });
      },
    };
  },
});

function zodKind(node: TSESTree.CallExpression): string | null {
  const callee = node.callee;
  if (callee.type !== AST_NODE_TYPES.MemberExpression) return null;
  if (callee.object.type !== AST_NODE_TYPES.Identifier || callee.object.name !== 'z') return null;
  if (callee.property.type !== AST_NODE_TYPES.Identifier) return null;
  return SIZED.has(callee.property.name) ? callee.property.name : null;
}

interface ChainCall {
  readonly name: string;
  readonly args: readonly TSESTree.CallExpressionArgument[];
}

/** Methods called on the result, in order: `z.string().min(1).max(9)` -> min, max. */
function chainCalls(node: TSESTree.Node): readonly ChainCall[] {
  const member = node.parent;
  if (
    member?.type !== AST_NODE_TYPES.MemberExpression ||
    member.object !== node ||
    member.property.type !== AST_NODE_TYPES.Identifier
  )
    return [];
  const call = member.parent;
  if (call.type !== AST_NODE_TYPES.CallExpression || call.callee !== member) return [];
  return [{ name: member.property.name, args: call.arguments }, ...chainCalls(call)];
}

function callsMaxEntries(arg: TSESTree.CallExpressionArgument): boolean {
  return (
    arg.type === AST_NODE_TYPES.CallExpression &&
    arg.callee.type === AST_NODE_TYPES.Identifier &&
    arg.callee.name === RECORD_BOUND
  );
}
