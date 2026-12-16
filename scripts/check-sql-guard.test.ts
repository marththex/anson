import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

// REQ-SEC-05: the runtime role cannot delete, and no code or migration issues DELETE or TRUNCATE.
// Test files and test/ helpers may clean up their own scratch databases.
const FORBIDDEN = /\bDELETE\s+FROM\b|\bTRUNCATE\s+(?:TABLE\s+)?["\w]/gi;
// GRANT/REVOKE statements name privileges (`revoke delete, truncate on t from role`). They remove
// power, so they are allowed; the privilege list is blanked out up to its ON keyword.
const PRIVILEGE_STATEMENT = /\b(?:GRANT|REVOKE)\b(?:(?!\bDELETE\s+FROM\b)[^;])*?\bON\b/gi;
const COMMENT_LINE = /^[ \t]*(?:\/\/|--|\*|\/\*).*$/gm;

function isAllowListed(path: string): boolean {
  const normal = path.replace(/\\/g, '/');
  return normal.startsWith('test/') || /\.test\.[cm]?[jt]sx?$/.test(normal);
}

function findViolations(files: Record<string, string>): string[] {
  const found: string[] = [];
  for (const [path, text] of Object.entries(files)) {
    if (isAllowListed(path)) continue;
    // Blank out whole-line comments (keeping newlines), then match across line breaks.
    const uncommented = text.replace(COMMENT_LINE, '');
    const code = uncommented.replace(PRIVILEGE_STATEMENT, (m) => m.replace(/[^\n]/g, ' '));
    for (const match of code.matchAll(FORBIDDEN)) {
      const line = code.slice(0, match.index).split('\n').length;
      found.push(`${path}:${line}`);
    }
  }
  return found;
}

function collect(dir: string, into: Record<string, string>): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name).replace(/\\/g, '/');
    if (entry.isDirectory()) collect(path, into);
    else if (/\.(ts|tsx|sql|mjs|js)$/.test(entry.name)) into[path] = readFileSync(path, 'utf8');
  }
}

describe('SQL guard (REQ-SEC-05)', () => {
  it('flags DELETE FROM and TRUNCATE in non-test code, also across lines', () => {
    const files = {
      'src/server/a.ts': 'await q("delete   from cards");',
      'src/server/b.ts': 'await q(`TRUNCATE TABLE audit`);',
      'migrations/0002.sql': 'TRUNCATE events;',
      'src/server/c.ts': 'const a = 1;\nawait q(`DELETE\n  FROM cards`);',
    };
    expect(findViolations(files)).toEqual([
      'src/server/a.ts:1',
      'src/server/b.ts:1',
      'migrations/0002.sql:1',
      'src/server/c.ts:2',
    ]);
  });

  it('allows GRANT and REVOKE statements that name DELETE or TRUNCATE', () => {
    const files = {
      'src/server/a.ts':
        'await q(`revoke delete, truncate on all tables in schema public from x`);',
      'src/server/b.ts':
        'await q(`alter default privileges in schema public revoke update, delete,\n truncate on tables from x`);',
      'migrations/0001.sql': 'GRANT SELECT, INSERT, DELETE ON items TO anson_app;',
    };
    expect(findViolations(files)).toEqual([]);
  });

  it('still flags DELETE FROM and TRUNCATE next to a GRANT or REVOKE', () => {
    const files = {
      'src/server/a.ts': 'await q("revoke all on t from x; delete from t");',
      'src/server/b.ts': 'await q("grant select on t to x; truncate t");',
      'src/server/c.ts': 'await q("revoke delete from t");',
    };
    expect(findViolations(files)).toEqual([
      'src/server/a.ts:1',
      'src/server/b.ts:1',
      'src/server/c.ts:1',
    ]);
  });

  it('allows test files, test helpers, comments and unrelated words', () => {
    const files = {
      'src/server/a.test.ts': 'q("DELETE FROM x")',
      'test/support/db.ts': 'q("truncate t")',
      'src/server/b.ts': '// never DELETE FROM here\nconst s = "[truncated]";',
    };
    expect(findViolations(files)).toEqual([]);
  });

  it('finds none in src/ and migrations/', () => {
    const files: Record<string, string> = {};
    collect('src', files);
    collect('migrations', files);
    expect(Object.keys(files).length).toBeGreaterThan(0);
    expect(findViolations(files)).toEqual([]);
  });
});
