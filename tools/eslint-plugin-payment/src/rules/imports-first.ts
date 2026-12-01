import { AST_NODE_TYPES } from '@typescript-eslint/utils';
import { createRule } from './create-rule.ts';

/** Imports hoist anyway; one placed after code hides a dependency from readers (and agents). */
export const importsFirst = createRule({
  name: 'imports-first',
  meta: {
    type: 'suggestion',
    docs: { description: 'All imports must come before any other statement' },
    messages: { importsFirst: 'Move this import to the top of the file, with the other imports.' },
    schema: [],
    defaultOptions: [],
  },
  create(context) {
    return {
      Program(program) {
        let seenCode = false;
        for (const node of program.body) {
          if (node.type === AST_NODE_TYPES.ImportDeclaration) {
            if (seenCode) context.report({ node, messageId: 'importsFirst' });
          } else {
            seenCode = true;
          }
        }
      },
    };
  },
});
