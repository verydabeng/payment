import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');
const fixturesDir = join(root, 'tools/lint-fixtures');

function listFixtures(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) return listFixtures(path);
    return name.endsWith('.ts') ? [path] : [];
  });
}

function expectedRules(source: string): string[] {
  const header = /^\/\/ expect-lint: (.+)$/m.exec(source)?.[1];
  if (header === undefined) throw new Error('fixture is missing its "// expect-lint:" header');
  if (header.startsWith('(none)')) return [];
  return header
    .split(',')
    .map((s) => s.trim())
    .sort();
}

describe('lint guardrails fire on known-bad code', () => {
  const eslint = new ESLint({ cwd: root, ignore: false });

  for (const file of listFixtures(fixturesDir)) {
    it(relative(fixturesDir, file), async () => {
      const [result] = await eslint.lintFiles([file]);
      const id = (m: { ruleId: string | null; message: string }): string =>
        m.ruleId ??
        (m.message.includes("'noInlineConfig'") ? 'inline-config-ignored' : `fatal: ${m.message}`);
      const actual = [...new Set(result?.messages.map(id))].sort();
      expect(actual).toEqual(expectedRules(readFileSync(file, 'utf8')));
    });
  }
});
