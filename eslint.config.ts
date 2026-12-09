/**
 * Lint is a correctness tool here, not style. Every rule below backs a row in the AGENTS.md rule table.
 * Error messages name what to do instead, so an agent can fix the violation without asking.
 */
import js from '@eslint/js';
import type { TSESLint } from '@typescript-eslint/utils';
import tseslint from 'typescript-eslint';
import { plugin as payment } from './tools/eslint-plugin-payment/src/index.ts';

/** Provider ids known to the repo. Branching on these outside connectors is a lint error (ADR 0001 §5). */
const PROVIDER_IDS = ['stripe', 'checkout', 'square'];

const config: TSESLint.FlatConfig.ConfigArray = [
  // .wrangler/ is wrangler dev's build output: present while the dev server runs.
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.wrangler/**',
      'coverage/**',
      'tools/lint-fixtures/**',
      // k6 scripts run in k6's own JS runtime, not Node or Workers.
      'tools/load/**',
    ],
  },
  // No inline `eslint-disable`: exceptions live here, reviewed, never sprinkled in code.
  { linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'off' } },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  ...tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: { parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname } },
    plugins: { payment },
    rules: {
      // --- correctness: unions must be handled explicitly; no `default` hiding a new variant ---
      '@typescript-eslint/switch-exhaustiveness-check': [
        'error',
        {
          allowDefaultCaseForExhaustiveSwitch: false,
          requireDefaultForNonUnion: true,
          considerDefaultExhaustiveForUnions: false,
        },
      ],
      // --- parse, don't cast: external data goes through a schema at the boundary ---
      '@typescript-eslint/consistent-type-assertions': ['error', { assertionStyle: 'never' }],
      'no-restricted-properties': [
        'error',
        {
          object: 'JSON',
          property: 'parse',
          message: 'Parse external data at the boundary with a schema (see AGENTS.md "Boundaries").',
        },
        { object: 'Math', property: 'random', message: 'Use crypto.getRandomValues / crypto.randomUUID.' },
      ],
      // --- IO only through ports ---
      'no-restricted-globals': [
        'error',
        {
          name: 'fetch',
          message:
            'Use HttpTransport from @payment/connector-kit so calls are timed, classified and redacted.',
        },
      ],
      'no-console': 'error',
      // --- package boundaries: import a package by its root, never its internals ---
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@payment/*/*', '!@payment/*/testing'],
              message: 'Import from the package root (or /testing in tests); internals are private.',
            },
          ],
        },
      ],
      // --- explicit contracts at module edges help agents read one file in isolation ---
      '@typescript-eslint/explicit-module-boundary-types': 'error',
      eqeqeq: ['error', 'always'],
      'no-param-reassign': 'error',
      // --- payment invariants ---
      'payment/imports-first': 'error',
      // --- scalability: no state shared across requests; storage stays bounded; no serial awaits ---
      'payment/no-module-state': 'error',
      'payment/bounded-storage': 'error',
      'no-await-in-loop': 'error',
      'payment/no-number-money': 'error',
      'payment/no-provider-branching': ['error', { providerIds: PROVIDER_IDS }],
    },
  },
  {
    // Core is pure domain: no clock, no randomness, no IO. Time and ids come in as arguments.
    files: ['packages/core/src/**/*.ts', 'tools/lint-fixtures/core/**/*.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: "NewExpression[callee.name='Date'][arguments.length=0]",
          message: 'Core is pure: take `now: Instant` as a parameter.',
        },
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message: 'Core is pure: take `now: Instant` as a parameter.',
        },
        {
          selector: "CallExpression[callee.object.name='crypto']",
          message: 'Core is pure: take ids from an IdGenerator port.',
        },
      ],
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['@payment/*'],
              message:
                '@payment/core depends on nothing. Move the code or invert the dependency with a port.',
            },
          ],
        },
      ],
    },
  },
  {
    // The boundary modules: the one transport allowed to call fetch, the one parser allowed to JSON.parse.
    files: ['packages/connector-kit/src/transport.ts'],
    rules: { 'no-restricted-globals': 'off' },
  },
  {
    files: ['packages/connector-kit/src/logger.ts'],
    rules: { 'no-console': 'off' },
  },
  {
    files: ['packages/connector-kit/src/parse.ts'],
    rules: { 'no-restricted-properties': 'off' },
  },
  {
    // The demo page runs in the browser and only talks to our own gateway: `fetch` there is not provider
    // IO (HttpTransport is server-side), and it narrates which provider served a payment, which is display,
    // not routing. Module state is the page's own state (one user per page, unlike a Worker isolate).
    // It holds no payment logic; every rule about money and parsing still applies.
    files: ['apps/web/src/**/*.ts'],
    rules: {
      'no-restricted-globals': 'off',
      'payment/no-provider-branching': 'off',
      'payment/no-module-state': 'off',
    },
  },
  {
    // Untrusted input enters here: every schema bounds its size (see AGENTS.md rule table).
    files: ['packages/gateway/src/**/*.ts', 'tools/lint-fixtures/gateway/**/*.ts'],
    rules: {
      'payment/bounded-input': 'error',
      'no-restricted-syntax': [
        'error',
        {
          selector:
            'CallExpression[callee.property.name=/^(text|json|arrayBuffer|blob|formData)$/][arguments.length=0]',
          message: 'Read request bodies with readBody() from ./body.ts: it enforces the size cap.',
        },
      ],
    },
  },
  {
    files: ['packages/gateway/src/body.ts'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    // A connector may branch on its own id; it is the one place that knows it.
    files: ['packages/connectors/src/**/*.ts', 'tools/lint-fixtures/connectors/**/*.ts'],
    rules: { 'payment/no-provider-branching': 'off' },
  },
  {
    files: ['**/*.test.ts', 'packages/*/test/**/*.ts', 'tools/eslint-plugin-payment/**/*.ts', '*.config.ts'],
    rules: {
      '@typescript-eslint/explicit-module-boundary-types': 'off',
      'no-restricted-properties': 'off',
      // Tests are single-request processes; fixture counters at module scope are fine there, and
      // simulations step through time on purpose.
      'payment/no-module-state': 'off',
      'no-await-in-loop': 'off',
    },
  },
];

export default config;
