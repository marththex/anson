// Jest runs TypeScript through @swc/jest, compiled to CommonJS (design 2.2).
// Source uses NodeNext `.js` specifiers; the mapper strips them so Jest resolves the .ts files.
const swc = (extra = {}) => [
  '@swc/jest',
  {
    jsc: {
      target: 'es2023',
      parser: { syntax: 'typescript', tsx: true },
      transform: { react: { runtime: 'automatic' } },
    },
    module: { type: 'commonjs' },
    ...extra,
  },
];

const common = {
  // Matches ts, tsx, js and mjs so ESM-only node_modules (d3-*) are compiled too.
  transform: { '^.+\\.(m?[jt]sx?)$': swc() },
  // Only the innermost node_modules segment is checked, so nested ESM-only copies (light-my-request's cookie@2) are compiled too.
  transformIgnorePatterns: [
    '/node_modules/(?!.*/node_modules/)(?!(d3-[^/]+|internmap|delaunator|robust-predicates|cookie|content-disposition)/)',
  ],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};

// Integration-folder suites that need no database; keep this list in step with the tests.
const NETWORK_TESTS = ['fake-llm.int.test.ts', 'provider-http.int.test.ts'];

export default {
  maxWorkers: 4,
  coverageProvider: 'v8',
  coverageThreshold: { global: { lines: 80 } },
  collectCoverageFrom: [
    'src/**/*.{ts,tsx}',
    '!src/**/main.ts',
    '!src/web/main.tsx',
    '!**/*.d.ts',
    '!**/*.test.{ts,tsx}',
  ],
  projects: [
    {
      ...common,
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['**/{src,evals,scripts,test}/**/*.test.ts'],
      testPathIgnorePatterns: ['/src/web/', '/test/integration/'],
    },
    {
      // Local sockets only (proxy, TLS front, fake model server): no database, so no globalSetup.
      ...common,
      displayName: 'network',
      testEnvironment: 'node',
      testMatch: NETWORK_TESTS.map((f) => '<rootDir>/test/integration/' + f),
      setupFilesAfterEnv: ['<rootDir>/test/support/integration-setup.ts'],
    },
    {
      ...common,
      displayName: 'integration',
      testEnvironment: 'node',
      testMatch: ['**/test/integration/**/*.int.test.ts'],
      testPathIgnorePatterns: NETWORK_TESTS,
      globalSetup: '<rootDir>/test/support/global-setup.ts',
      globalTeardown: '<rootDir>/test/support/global-teardown.ts',
      setupFilesAfterEnv: ['<rootDir>/test/support/integration-setup.ts'],
    },
    {
      ...common,
      displayName: 'web',
      testEnvironment: 'jsdom',
      testMatch: ['**/src/web/**/*.test.{ts,tsx}'],
      setupFilesAfterEnv: ['<rootDir>/test/support/web-setup.ts'],
      moduleNameMapper: {
        ...common.moduleNameMapper,
        '\\.css$': '<rootDir>/test/support/style-stub.cjs',
      },
    },
  ],
};
