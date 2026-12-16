import { execFileSync } from 'node:child_process';
import { join, resolve } from 'node:path';

// Runs the repo's ESLint config on fixture strings under virtual file paths, so each guard rule
// is checked on code that violates it and on code that is allowed to use it (REQ-TEST-01).
//
// Jest compiles to CommonJS and cannot load the ESM `eslint.config.js` through ESLint's dynamic
// import, so the ESLint Node API runs in a child Node process that loads the config natively.
const repoRoot = resolve(__dirname, '..');
const fixtureDir = join(repoRoot, 'test', 'fixtures', 'lint');

interface LintCase {
  key: string;
  fixture: string;
  filePath: string;
}

interface LintOutcome {
  ruleIds: string[];
  messages: string[];
}

const lintScript = `
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ESLint } from 'eslint';
import tseslint from 'typescript-eslint';

const { root, fixtureDir, cases } = JSON.parse(readFileSync(0, 'utf8'));
// Fixture paths are virtual, so they are outside the tsconfig projects. The guard rules under
// test are syntactic, so type-aware rules and the typed parser are turned off for these lint runs.
const typedRuleOff = Object.fromEntries(
  tseslint.configs.recommendedTypeChecked
    .flatMap((c) => Object.keys(c.rules ?? {}))
    .map((r) => [r, 'off']),
);
const eslint = new ESLint({
  cwd: root,
  overrideConfig: [{ languageOptions: { parserOptions: { project: null } }, rules: typedRuleOff }],
});
const out = {};
for (const c of cases) {
  const text = readFileSync(join(fixtureDir, c.fixture + '.txt'), 'utf8');
  const [result] = await eslint.lintText(text, { filePath: join(root, c.filePath) });
  out[c.key] = {
    ruleIds: result.messages.map((m) => m.ruleId ?? 'parse-error'),
    messages: result.messages.map((m) => m.message),
  };
}
process.stdout.write(JSON.stringify(out));
`;

function lintAll(cases: LintCase[]): Record<string, LintOutcome> {
  const stdout = execFileSync(process.execPath, ['--input-type=module', '-e', lintScript], {
    input: JSON.stringify({ root: repoRoot, fixtureDir, cases }),
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  return JSON.parse(stdout) as Record<string, LintOutcome>;
}

const cases: LintCase[] = [
  // Static boundaries
  { key: 'web->server', fixture: 'web-imports-server.violation', filePath: 'src/web/Page.tsx' },
  { key: 'web->shared', fixture: 'web-imports-server.compliant', filePath: 'src/web/Page.tsx' },
  { key: 'web->server dir', fixture: 'bare-web-server.violation', filePath: 'src/web/Page.tsx' },
  { key: 'server->web', fixture: 'server-imports-web.violation', filePath: 'src/server/route.ts' },
  {
    key: 'server->shared',
    fixture: 'server-imports-web.compliant',
    filePath: 'src/server/route.ts',
  },
  { key: 'shared->web', fixture: 'shared-imports-web.violation', filePath: 'src/shared/types.ts' },
  {
    key: 'shared->server',
    fixture: 'shared-imports-server.violation',
    filePath: 'src/shared/types.ts',
  },
  // Dynamic boundaries
  { key: 'dyn web->server', fixture: 'dyn-web-server.violation', filePath: 'src/web/Page.tsx' },
  { key: 'dyn web->shared', fixture: 'dyn-web-shared.compliant', filePath: 'src/web/Page.tsx' },
  { key: 'dyn server->web', fixture: 'dyn-server-web.violation', filePath: 'src/server/route.ts' },
  {
    key: 'dyn shared->server',
    fixture: 'dyn-shared-server.violation',
    filePath: 'src/shared/t.ts',
  },
  { key: 'dyn shared->web', fixture: 'dyn-shared-web.violation', filePath: 'src/shared/t.ts' },
  // import.meta
  { key: 'meta-server', fixture: 'import-meta.violation', filePath: 'src/server/config.ts' },
  { key: 'meta-main', fixture: 'import-meta.violation', filePath: 'src/server/main.ts' },
  { key: 'meta-scripts', fixture: 'import-meta.violation', filePath: 'scripts/dev.ts' },
  { key: 'meta-ok', fixture: 'import-meta.compliant', filePath: 'src/server/config.ts' },
  // Clock
  { key: 'clock-server', fixture: 'clock.violation', filePath: 'src/server/jobs/queue.ts' },
  { key: 'clock-main', fixture: 'clock.violation', filePath: 'src/server/main.ts' },
  { key: 'clock-impl', fixture: 'clock.violation', filePath: 'src/shared/clock.ts' },
  { key: 'clock-shared', fixture: 'clock.violation', filePath: 'src/shared/other.ts' },
  { key: 'clock-test', fixture: 'clock.violation', filePath: 'src/server/jobs/queue.test.ts' },
  { key: 'clock-ok', fixture: 'clock.compliant', filePath: 'src/server/jobs/queue.ts' },
  // Snapshots
  { key: 'snapshot', fixture: 'snapshot.violation', filePath: 'src/web/Title.test.tsx' },
  {
    key: 'snapshot-inline',
    fixture: 'snapshot-inline.violation',
    filePath: 'src/web/Title.test.tsx',
  },
  { key: 'snapshot-ok', fixture: 'snapshot.compliant', filePath: 'src/web/Title.test.tsx' },
];

let results: Record<string, LintOutcome> = {};

beforeAll(() => {
  results = lintAll(cases);
});

const RESTRICTED_IMPORTS = 'no-restricted-imports';
const RESTRICTED_SYNTAX = 'no-restricted-syntax';

describe('ESLint static boundary rules', () => {
  it('blocks src/web from importing src/server, including bare directory imports', () => {
    expect(results['web->server']?.ruleIds).toContain(RESTRICTED_IMPORTS);
    expect(results['web->server dir']?.ruleIds).toContain(RESTRICTED_IMPORTS);
  });

  it('lets src/web import src/shared', () => {
    expect(results['web->shared']?.ruleIds).not.toContain(RESTRICTED_IMPORTS);
  });

  it('blocks src/server from importing src/web', () => {
    expect(results['server->web']?.ruleIds).toContain(RESTRICTED_IMPORTS);
  });

  it('lets src/server import src/shared', () => {
    expect(results['server->shared']?.ruleIds).not.toContain(RESTRICTED_IMPORTS);
  });

  it('blocks src/shared from importing src/web and src/server', () => {
    expect(results['shared->web']?.ruleIds).toContain(RESTRICTED_IMPORTS);
    expect(results['shared->server']?.ruleIds).toContain(RESTRICTED_IMPORTS);
  });
});

describe('ESLint dynamic import boundary rules', () => {
  it('blocks dynamic import() of src/server from src/web', () => {
    expect(results['dyn web->server']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('allows dynamic import() of src/shared, including names that only contain "server"', () => {
    expect(results['dyn web->shared']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });

  it('blocks dynamic import() of src/web from src/server', () => {
    expect(results['dyn server->web']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('blocks dynamic import() across src/shared in both directions', () => {
    expect(results['dyn shared->server']?.ruleIds).toContain(RESTRICTED_SYNTAX);
    expect(results['dyn shared->web']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });
});

describe('ESLint import.meta rule', () => {
  it('rejects import.meta in ordinary server code', () => {
    expect(results['meta-server']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('allows import.meta in src/server/main.ts and scripts/', () => {
    expect(results['meta-main']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
    expect(results['meta-scripts']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });

  it('stays silent on compliant code', () => {
    expect(results['meta-ok']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });
});

describe('ESLint clock rule', () => {
  it('rejects Date.now() and new Date() in server code', () => {
    const messages = results['clock-server']?.messages ?? [];
    expect(messages).toContain('Use the injected Clock instead of Date.now().');
    expect(messages).toContain('Use the injected Clock instead of new Date().');
  });

  it('applies the clock rule to src/server/main.ts', () => {
    expect(results['clock-main']?.messages).toContain(
      'Use the injected Clock instead of Date.now().',
    );
  });

  it('applies the clock rule to other src/shared files', () => {
    expect(results['clock-shared']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('allows the Clock implementation and tests', () => {
    expect(results['clock-impl']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
    expect(results['clock-test']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });

  it('allows new Date(value) and injected clocks', () => {
    expect(results['clock-ok']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });
});

describe('ESLint snapshot rule', () => {
  it('rejects toMatchSnapshot in tests', () => {
    expect(results['snapshot']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('rejects toMatchInlineSnapshot in tests', () => {
    expect(results['snapshot-inline']?.ruleIds).toContain(RESTRICTED_SYNTAX);
  });

  it('stays silent on behavior assertions', () => {
    expect(results['snapshot-ok']?.ruleIds).not.toContain(RESTRICTED_SYNTAX);
  });
});
