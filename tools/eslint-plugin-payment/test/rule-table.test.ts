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
        // On for production code (or, for `rule@path`, for that file only), and proven by a fixture.
        // `@` at position 0 belongs to a scoped plugin name (`@typescript-eslint/...`), not a path.
        const at = target.lastIndexOf('@');
        const rule = at > 0 ? target.slice(0, at) : target;
        const scope = at > 0 ? target.slice(at + 1) : 'packages/core/src/index.ts';
        expect(existsSync(join(root, scope)), `${scope} exists`).toBe(true);
        const config: unknown = await new ESLint({ cwd: root }).calculateConfigForFile(scope);
        const severity = ruleSeverity(config, rule);
        expect([2, 'error'], `${rule} must be 'error' for ${scope}`).toContain(severity);
        expect(
          fixtureExpectations().has(rule),
          `add a fixture in tools/lint-fixtures that breaks ${rule}`,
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
