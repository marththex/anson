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
  transformIgnorePatterns: ['/node_modules/(?!(d3-[^/]+|internmap|delaunator|robust-predicates)/)'],
  moduleNameMapper: { '^(\\.{1,2}/.*)\\.js$': '$1' },
};

export default {
  maxWorkers: 4,
  coverageProvider: 'v8',
  coverageThreshold: { global: { lines: 80 } },
  collectCoverageFrom: ['src/**/*.{ts,tsx}', '!src/**/main.ts', '!src/web/main.tsx', '!**/*.d.ts'],
  projects: [
    {
      ...common,
      displayName: 'unit',
      testEnvironment: 'node',
      testMatch: ['**/{src,evals,scripts}/**/*.test.ts'],
      testPathIgnorePatterns: ['/src/web/'],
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
