// @ts-check
import js from '@eslint/js';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import reactHooks from 'eslint-plugin-react-hooks';
import jsxA11y from 'eslint-plugin-jsx-a11y';

// Files covered by a tsconfig, so type-aware rules can run.
const typedFiles = [
  'src/**/*.{ts,tsx}',
  'test/**/*.{ts,tsx}',
  'e2e/**/*.{ts,tsx}',
  'evals/**/*.{ts,tsx}',
  'scripts/**/*.{ts,tsx}',
  'playwright.config.ts',
  'playwright.ollama.config.ts',
];

// Guards for no-restricted-syntax. Flat config replaces a rule's options per block, so each block
// builds its full list with guards(). Known limits: Date.now() reached through an alias such as
// `globalThis.Date.now()` or `Date['now']()` is not caught; dynamic imports built from template
// strings are not checked.
const exportDefault = { selector: 'ExportDefaultDeclaration', message: 'Use named exports.' };
const snapshotGuard = {
  selector: 'MemberExpression[property.name=/^toMatch(Inline)?Snapshot$/]',
  message: 'Snapshot tests are banned. Assert on behavior instead.',
};
const importMetaGuard = {
  selector: "MetaProperty[meta.name='import'][property.name='meta']",
  message: 'import.meta is allowed only in src/server/main.ts and scripts/.',
};
const clockGuards = [
  {
    selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
    message: 'Use the injected Clock instead of Date.now().',
  },
  {
    selector: "NewExpression[callee.name='Date'][arguments.length=0]",
    message: 'Use the injected Clock instead of new Date().',
  },
];
// Dynamic import() is not seen by no-restricted-imports, so it gets its own selector. The regex
// matches a path segment named after the side, such as '../../server/x', '../server', or '@/web', but not 'server-utils'.
function dynamicImportGuard(side) {
  return {
    selector: `ImportExpression[source.value=/(^|[^A-Za-z0-9_-])${side}($|[^A-Za-z0-9_-])/]`,
    message: `Dynamic import of src/${side} is restricted from this layer.`,
  };
}

// An approval (`OnBehalfOf`) skips the autonomy resolver, the pause, the budget and the write
// limits, so `proposal.accept` (src/server/commands/proposals.ts) is the only code that makes one,
// through `mintOnBehalfOf`. A cast would make an unregistered object, which `isOnBehalfOf` and the
// pipeline refuse; the selectors keep the cast out of the code anyway.
const onBehalfOfCastGuards = ['TSAsExpression', 'TSTypeAssertion', 'TSSatisfiesExpression'].map(
  (node) => ({
    selector: `${node}[typeAnnotation.typeName.name='OnBehalfOf']`,
    message: 'An OnBehalfOf is made only by mintOnBehalfOf, called from proposals.ts.',
  }),
);

/**
 * @param {{ importMeta?: boolean, clock?: boolean, dynamicBans?: string[], onBehalfOf?: boolean }} options
 */
function guards({ importMeta = true, clock = false, dynamicBans = [], onBehalfOf = false } = {}) {
  return [
    exportDefault,
    snapshotGuard,
    ...(importMeta ? [importMetaGuard] : []),
    ...(clock ? clockGuards : []),
    ...(onBehalfOf ? onBehalfOfCastGuards : []),
    ...dynamicBans.map(dynamicImportGuard),
  ];
}

// Config files are the only place default exports are allowed.
const configFiles = [
  'eslint.config.js',
  'jest.config.mjs',
  'vite.config.ts',
  'playwright.config.ts',
  'playwright.ollama.config.ts',
  // Jest requires a default export from globalSetup and globalTeardown.
  'global-setup.ts',
  'global-teardown.ts',
];

export default tseslint.config(
  {
    ignores: [
      'dist/**',
      'coverage/**',
      'node_modules/**',
      '.anson-dev/**',
      'playwright-report/**',
      'test-results/**',
      '.agents/**',
      '.kiro/**',
      'docs/**',
    ],
  },
  js.configs.recommended,
  {
    files: ['**/*.{js,mjs,cjs,ts,tsx}'],
    languageOptions: { globals: globals.node },
  },
  {
    files: ['src/web/**/*.{ts,tsx}', 'test/**/*.{ts,tsx}'],
    languageOptions: { globals: globals.browser },
  },
  {
    files: [...typedFiles],
    extends: [tseslint.configs.recommendedTypeChecked],
    languageOptions: {
      parserOptions: {
        project: ['./tsconfig.server.json', './tsconfig.web.json', './tsconfig.test.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
    },
  },
  {
    files: ['**/*.{ts,tsx}'],
    plugins: { '@typescript-eslint': tseslint.plugin },
    rules: {
      '@typescript-eslint/consistent-type-definitions': ['error', 'interface'],
      '@typescript-eslint/no-explicit-any': 'error',
      'no-restricted-syntax': ['error', ...guards()],
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    rules: { 'no-restricted-syntax': ['error', importMetaGuard] },
  },
  {
    // Server code takes time from the Clock. Tests may use the real clock, and the Clock
    // implementation (src/shared/clock.ts) is where it is read.
    files: ['src/server/**/*.ts'],
    ignores: ['src/server/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...guards({ clock: true, dynamicBans: ['web'], onBehalfOf: true }),
      ],
    },
  },
  {
    // main.ts is the composition root: it may read import.meta and the system clock.
    files: ['src/server/main.ts'],
    rules: {
      'no-restricted-syntax': [
        'error',
        ...guards({ importMeta: false, clock: true, dynamicBans: ['web'], onBehalfOf: true }),
      ],
    },
  },
  {
    // The module that makes an OnBehalfOf registers it, which is the one cast.
    files: ['src/server/commands/on-behalf-of.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...guards({ clock: true, dynamicBans: ['web'] })],
    },
  },
  {
    files: ['src/server/**/*.test.ts'],
    rules: { 'no-restricted-syntax': ['error', ...guards({ dynamicBans: ['web'] })] },
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    rules: { 'no-restricted-syntax': ['error', ...guards({ dynamicBans: ['server'] })] },
  },
  {
    files: ['src/shared/**/*.ts'],
    ignores: ['src/shared/**/*.test.ts'],
    rules: {
      'no-restricted-syntax': ['error', ...guards({ clock: true, dynamicBans: ['server', 'web'] })],
    },
  },
  {
    // The Clock implementation is the one file that may read the system clock.
    files: ['src/shared/clock.ts'],
    rules: { 'no-restricted-syntax': ['error', ...guards({ dynamicBans: ['server', 'web'] })] },
  },
  {
    // scripts/ may read import.meta, and the Clock rule does not apply to it.
    files: ['scripts/**/*.{ts,tsx}'],
    rules: { 'no-restricted-syntax': ['error', ...guards({ importMeta: false })] },
  },
  {
    files: ['scripts/**/*.{js,mjs,cjs}'],
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    files: configFiles.map((name) => `**/${name}`),
    rules: { 'no-restricted-syntax': 'off' },
  },
  {
    files: ['src/web/**/*.{ts,tsx}'],
    plugins: reactHooks.configs.flat.recommended.plugins,
    rules: reactHooks.configs.flat.recommended.rules,
  },
  {
    files: ['src/web/**/*.tsx'],
    plugins: jsxA11y.flatConfigs.recommended.plugins,
    rules: jsxA11y.flatConfigs.recommended.rules,
  },
  {
    // Segment-based groups: '**/server' catches a bare directory import; the '/**' form catches
    // subpaths.
    files: ['src/web/**/*.{ts,tsx}'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/server', '**/server/**'],
              message: 'Web code cannot import src/server.',
            },
          ],
        },
      ],
    },
  },
  {
    files: ['src/server/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['**/web', '**/web/**'], message: 'Server code cannot import src/web.' },
            {
              group: ['**/on-behalf-of', '**/on-behalf-of.js'],
              importNames: ['mintOnBehalfOf'],
              message: 'Only proposals.ts (proposal.accept) makes an OnBehalfOf.',
            },
          ],
        },
      ],
    },
  },
  {
    // proposal.accept is the one maker; unit tests may build one to test what takes it.
    files: ['src/server/commands/proposals.ts', 'src/server/**/*.test.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            { group: ['**/web', '**/web/**'], message: 'Server code cannot import src/web.' },
          ],
        },
      ],
    },
  },
  {
    files: ['src/shared/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: ['**/server', '**/server/**', '**/web', '**/web/**'],
              message: 'src/shared imports neither side.',
            },
          ],
        },
      ],
    },
  },
);
