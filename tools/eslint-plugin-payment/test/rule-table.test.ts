import { accessSync, constants, existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import { describe, expect, it } from 'vitest';

const root = join(import.meta.dirname, '../../..');

/** Enforcer tokens from the AGENTS.md rule table, e.g. `eslint:no-console`. */
function enforcers(): string[] {
  const md = readFileSync(join(root, 'AGENTS.md'), 'utf8');
  const table = md.slice(md.indexOf('## Rule table'), md.indexOf('### Judgment rules'));
  return [...table.matchAll(/`((?:eslint|test|hook|ci):[^`]+)`/g)].map((m) => m[1] ?? '');
}

function fixtureExpectations(): Set<string> {
  const dir = join(root, 'tools/lint-fixtures');
  const walk = (d: string): string[] =>
    readdirSync(d).flatMap((n) => (statSync(join(d, n)).isDirectory() ? walk(join(d, n)) : [join(d, n)]));
  const rules = walk(dir)
    .filter((f) => f.endsWith('.ts'))
    .flatMap((f) => /^\/\/ expect-lint: (.+)$/m.exec(readFileSync(f, 'utf8'))?.[1]?.split(',') ?? [])
    .map((s) => s.trim());
  return new Set(rules);
}

function ruleSeverity(config: unknown, name: string): unknown {
  if (typeof config !== 'object' || config === null || !('rules' in config)) return undefined;
  const rules: unknown = config.rules;
  if (typeof rules !== 'object' || rules === null) return undefined;
  const setting: unknown = Object.entries(rules).find(([key]) => key === name)?.[1];
  const first: unknown = Array.isArray(setting) ? setting[0] : setting;
  return first;
}

describe('AGENTS.md rule table', () => {
  const tokens = enforcers();

  it('lists enforcers', () => {
    expect(tokens.length).toBeGreaterThan(0);
  });

  for (const token of tokens) {
    const [kind, target = ''] = token.split(/:(.*)/s);
    it(token, async () => {
      if (kind === 'eslint') {
        // On for production code, and proven by a fixture.
        const config: unknown = await new ESLint({ cwd: root }).calculateConfigForFile(
          'packages/core/src/index.ts',
        );
        const severity = ruleSeverity(config, target);
        expect([2, 'error'], `${target} must be 'error' for packages/**/src`).toContain(severity);
        expect(
          fixtureExpectations().has(target),
          `add a fixture in tools/lint-fixtures that breaks ${target}`,
        ).toBe(true);
      } else if (kind === 'test') {
        expect(existsSync(join(root, target)), `${target} exists`).toBe(true);
      } else {
        expect(() => {
          accessSync(join(root, target), constants.X_OK);
        }, `${target} is executable`).not.toThrow();
      }
    });
  }
});
