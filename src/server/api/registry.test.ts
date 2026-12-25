import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  INSTANCE_TABLES,
  boardDataTables,
  migrationTables,
} from '../../../test/support/board-tables';
import { BOARD_WRITERS, ROUTE_REGISTRY, routeKey } from './registry';

const ROOT = process.cwd();
/** Where SQL that writes board data may live (REQ-CMD-01#3). */
const WRITE_DIRS = ['src/server/commands/', 'src/server/db/'];
/** The one file outside those directories that writes board-keyed tables: the run writer of the agent
 * loop (P3-20) owns Anson's own run log. These rows say what a run did and spent; they are not board
 * content, no command reads them to decide a board change, and the writer never touches another
 * table. A new table here must be added on purpose. */
const RUN_WRITER = {
  file: 'src/server/anson/runs-repo.ts',
  tables: ['anson_messages', 'anson_runs', 'model_calls'],
} as const;
/** Command-layer helpers that write board rows; outside the command layer only a named writer
 * may import them. */
const WRITE_HELPERS = ['insertEvents', 'upsertMember'];
/** The generic write machinery: the SQL builders that make an INSERT or UPDATE from a table name and
 * a record (src/server/db/sql.ts) and the command layer's entry points. Whoever calls them writes
 * board data, whatever table name they pass, so the SQL scan above cannot see it. Only the files
 * listed per helper may use it outside `src/server/commands/**` and `src/server/db/**` (an
 * empty list means nobody). A later caller (the Anson tool layer, the job runner) must be added
 * here on purpose. */
const GENERIC_WRITE_HELPERS: Record<string, readonly string[]> = {
  insertStatement: [],
  updateStatement: [],
  quoteIdent: [],
  applyParsed: [],
  applyCommand: [],
  // The demo seed runs every board write as a command with a fake clock (P2-16, decisions.md).
  // The write tools of Anson (P3-23) make every write through `write()` of `write-common.ts`, the
  // one call site: the handlers of write-items.ts, write-sprints.ts and write-memory.ts reach it
  // and never the pipeline itself (write.test.ts checks that each mutating tool does).
  executeCommand: [
    'src/server/anson/tools/write-common.ts',
    'src/server/api/commands.ts',
    'src/server/seed/demo.ts',
  ],
};

/** Source without comments, so prose such as "UPDATE items" in a doc comment is not a write. */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|[^:'"`])\/\/.*$/gm, '$1');
}

/** The writes to `tables` found in `source`: INSERT INTO, UPDATE, DELETE FROM, TRUNCATE, COPY. */
export function findBoardDataWrites(source: string, tables: readonly string[]): string[] {
  const names = tables.join('|');
  const ref = String.raw`(?:only\s+)?(?:"?public"?\.)?"?(${names})"?(?![A-Za-z0-9_])`;
  const pattern = new RegExp(
    String.raw`\b(insert\s+into|update|delete\s+from|truncate(?:\s+table)?|copy|merge\s+into)\s+${ref}`,
    'gi',
  );
  return [...stripComments(source).matchAll(pattern)].map(
    (m) => `${m[1]?.replace(/\s+/g, ' ').toUpperCase()} ${m[2]}`,
  );
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(path.join(ROOT, dir))) {
    const rel = `${dir}/${entry}`;
    if (statSync(path.join(ROOT, rel)).isDirectory()) {
      if (entry !== 'node_modules') out.push(...sourceFiles(rel));
    } else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry) && !entry.endsWith('.d.ts')) {
      out.push(rel);
    }
  }
  return out;
}

const productionFiles = (): string[] =>
  ['src', 'scripts'].flatMap((d) => sourceFiles(d)).filter((f) => !/\.test\./.test(f));

const read = (rel: string): string => readFileSync(path.join(ROOT, rel), 'utf8');

describe('the board data tables', () => {
  it('are every migration table that is not an instance table', () => {
    const tables = boardDataTables();
    expect(tables).toEqual(
      expect.arrayContaining([
        'boards',
        'board_state',
        'board_members',
        'columns',
        'sprints',
        'items',
        'events',
        'item_links',
        'comments',
        'sprint_commitments',
        'sprint_capacity',
      ]),
    );
    expect(tables.filter((t) => INSTANCE_TABLES.includes(t))).toEqual([]);
    // Every instance table the list names really exists (a rename must not hide a table).
    for (const t of INSTANCE_TABLES) expect(migrationTables()).toContain(t);
  });
});

describe('findBoardDataWrites', () => {
  const tables = ['items', 'board_members'];

  it('finds every kind of write, however it is spelled', () => {
    const found = findBoardDataWrites(
      [
        'INSERT INTO items (a) VALUES (1)',
        'insert\n  into public.board_members (a)',
        'UPDATE "items" SET a = 1',
        'delete from items',
        'TRUNCATE TABLE items',
        'WITH x AS (UPDATE board_members SET role = $1 RETURNING 1) SELECT 1',
      ].join('\n'),
      tables,
    );
    expect(found).toEqual([
      'INSERT INTO items',
      'INSERT INTO board_members',
      'UPDATE items',
      'DELETE FROM items',
      'TRUNCATE TABLE items',
      'UPDATE board_members',
    ]);
  });

  it('ignores reads, row locks, comments and other tables', () => {
    expect(
      findBoardDataWrites(
        [
          'SELECT * FROM items FOR UPDATE',
          'SELECT 1 FROM boards FOR NO KEY UPDATE',
          'INSERT INTO items_archive (a) VALUES (1)',
          'INSERT INTO invites (a) VALUES (1)',
          'ON CONFLICT (a) DO UPDATE SET b = 1',
          '// UPDATE items SET a = 1',
          '/* INSERT INTO items */',
          '/**\n * UPDATE items in a doc comment\n */',
        ].join('\n'),
        tables,
      ),
    ).toEqual([]);
  });
});

describe('who writes board data (REQ-CMD-01#3)', () => {
  it('only src/server/commands/** and src/server/db/** hold SQL that writes a board data table', () => {
    const tables = boardDataTables();
    const files = productionFiles();
    expect(files.length).toBeGreaterThan(40);
    const offenders = files
      .filter((f) => !WRITE_DIRS.some((d) => f.startsWith(d)))
      .flatMap((f) =>
        findBoardDataWrites(
          read(f),
          f === RUN_WRITER.file
            ? tables.filter((t) => !(RUN_WRITER.tables as readonly string[]).includes(t))
            : tables,
        ).map((w) => `${f}: ${w}`),
      );
    expect(offenders).toEqual([]);
    // The run writer writes its three tables, and the scan sees it do so.
    const runWrites = findBoardDataWrites(read(RUN_WRITER.file), tables).map((w) =>
      w.replace(/^[A-Z ]+ /, ''),
    );
    expect([...new Set(runWrites)].sort()).toEqual([...RUN_WRITER.tables]);
    // The scan sees real writes where they are allowed (it is not blind).
    const inside = files
      .filter((f) => f.startsWith('src/server/commands/'))
      .flatMap((f) => findBoardDataWrites(read(f), tables));
    expect(inside.length).toBeGreaterThan(20);
  });

  it('lets only the named writers import the command layer’s write helpers', () => {
    const allowed = Object.values(BOARD_WRITERS).map((w) => w.file);
    const importers = productionFiles()
      .filter((f) => !f.startsWith('src/server/commands/'))
      .filter((f) => {
        const code = stripComments(read(f));
        return WRITE_HELPERS.some((h) => new RegExp(String.raw`\b${h}\b`).test(code));
      });
    expect(importers.sort()).toEqual([...allowed].sort());
  });

  it('lets only the listed files use the generic write helpers and command entry points', () => {
    const outside = productionFiles().filter((f) => !WRITE_DIRS.some((d) => f.startsWith(d)));
    for (const [helper, allowed] of Object.entries(GENERIC_WRITE_HELPERS)) {
      const users = outside
        .filter((f) => new RegExp(String.raw`\b${helper}\b`).test(stripComments(read(f))))
        .sort();
      expect([helper, users]).toEqual([helper, [...allowed].sort()]);
    }
  });

  it('names generic helpers that exist, so a rename cannot switch the guard off', () => {
    const inside = productionFiles()
      .filter((f) => WRITE_DIRS.some((d) => f.startsWith(d)))
      .map((f) => stripComments(read(f)))
      .join('\n');
    for (const helper of Object.keys(GENERIC_WRITE_HELPERS)) {
      expect([helper, new RegExp(String.raw`function ${helper}\b`).test(inside)]).toEqual([
        helper,
        true,
      ]);
    }
    for (const files of Object.values(GENERIC_WRITE_HELPERS)) {
      for (const file of files) expect(() => read(file)).not.toThrow();
    }
  });

  it('names writers that exist', () => {
    for (const writer of Object.values(BOARD_WRITERS)) {
      expect(read(writer.file)).toMatch(new RegExp(String.raw`function ${writer.fn}\b`));
    }
  });
});

describe('the route registry', () => {
  it('keys every entry as METHOD /api/... and keeps writers consistent', () => {
    for (const [key, entry] of Object.entries(ROUTE_REGISTRY)) {
      expect(key).toMatch(/^(GET|POST|PUT|PATCH|DELETE) \/api\//);
      if (entry.mutates && entry.writes === 'allowlisted') {
        expect(BOARD_WRITERS[entry.writer]).toBeDefined();
      }
    }
    expect(routeKey('post', '/api/boards')).toBe('POST /api/boards');
  });
});
