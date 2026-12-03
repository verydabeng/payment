import { AST_NODE_TYPES, type TSESTree } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

const MUTABLE_CONTAINERS: ReadonlySet<string> = new Set(['Map', 'Set', 'WeakMap', 'WeakSet', 'Array']);

/**
 * No mutable state at module scope. A Worker isolate serves many requests and tenants at once, so a
 * module-level `let` or `new Map()` is shared, unbounded, and lost on eviction: a correctness and a
 * scaling bug. Per-isolate caches go through `memoizeByObject` from @payment/core; per-request state
 * is passed explicitly; durable state goes to storage.
 */
export const noModuleState = createRule({
  name: 'no-module-state',
  meta: {
    type: 'problem',
    docs: { description: 'Disallow mutable state at module scope' },
    messages: {
      mutableBinding:
        'Module-level `{{kind}}` is state shared by every request in the isolate. Use `const`, pass the value in, or cache with `memoizeByObject` from @payment/core.',
      mutableContainer:
        'Module-level `new {{name}}()` is state shared by every request in the isolate (unbounded, lost on eviction). For a constant lookup table annotate it `ReadonlySet`/`ReadonlyMap`/`readonly T[]`; for a cache use `memoizeByObject` from @payment/core.',
    },
    defaultOptions: [],
    schema: [],
  },
  create(context) {
    function checkDeclaration(decl: TSESTree.VariableDeclaration): void {
      if (decl.kind === 'let' || decl.kind === 'var') {
        context.report({ node: decl, messageId: 'mutableBinding', data: { kind: decl.kind } });
        return;
      }
      for (const d of decl.declarations) {
        const init = d.init;
        if (isReadonlyAnnotated(d)) continue; // `const X: ReadonlySet<…> = new Set(…)`: TS forbids mutation
        if (
          init?.type === AST_NODE_TYPES.NewExpression &&
          init.callee.type === AST_NODE_TYPES.Identifier &&
          MUTABLE_CONTAINERS.has(init.callee.name)
        ) {
          context.report({ node: init, messageId: 'mutableContainer', data: { name: init.callee.name } });
        }
      }
    }
    return {
      Program(program) {
        for (const stmt of program.body) {
          if (stmt.type === AST_NODE_TYPES.VariableDeclaration) checkDeclaration(stmt);
          if (
            (stmt.type === AST_NODE_TYPES.ExportNamedDeclaration ||
              stmt.type === AST_NODE_TYPES.ExportDefaultDeclaration) &&
            stmt.declaration?.type === AST_NODE_TYPES.VariableDeclaration
          )
            checkDeclaration(stmt.declaration);
        }
      },
    };
  },
});

function isReadonlyAnnotated(d: TSESTree.VariableDeclarator): boolean {
  const t = d.id.typeAnnotation?.typeAnnotation;
  if (t === undefined) return false;
  if (t.type === AST_NODE_TYPES.TSTypeOperator) return t.operator === 'readonly';
  return (
    t.type === AST_NODE_TYPES.TSTypeReference &&
    t.typeName.type === AST_NODE_TYPES.Identifier &&
    t.typeName.name.startsWith('Readonly')
  );
}
