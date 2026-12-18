import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { findDirLeftovers, findProcessLeftovers } from './check-test-leftovers.js';

describe('findDirLeftovers', () => {
  it('reports harness dirs and ignores the persistent dev cluster', () => {
    const root = mkdtempSync(join(tmpdir(), 'anson-leftovers-'));
    try {
      const names = [
        'pg',
        'pg-test-12',
        'pg-itest-3',
        'e2e-9',
        'migrate-fixtures-x',
        'm0001-fixtures-y',
      ];
      for (const name of names) mkdirSync(join(root, name));
      expect(findDirLeftovers(root)).toEqual([
        'e2e-9',
        'm0001-fixtures-y',
        'migrate-fixtures-x',
        'pg-itest-3',
        'pg-test-12',
      ]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('returns nothing when the root does not exist', () => {
    expect(findDirLeftovers(join(tmpdir(), 'anson-leftovers-missing'))).toEqual([]);
  });
});

describe('findProcessLeftovers', () => {
  const root = 'C:\\repo\\.anson-dev';

  it('matches postmasters running from a harness dir, on either slash style and case', () => {
    const lines = [
      '"C:\\x\\postgres.exe" -D "C:\\repo\\.anson-dev\\pg-test-99" -p 5444',
      'postgres -D c:/REPO/.anson-dev/pg-itest-7 -p 5445',
    ];
    expect(findProcessLeftovers(lines, root)).toEqual(lines);
  });

  it('ignores the dev cluster and unrelated postgres servers', () => {
    const lines = [
      'postgres.exe -D C:\\repo\\.anson-dev\\pg -p 5432',
      'postgres -D /var/lib/postgresql/data',
      'postgres -D C:\\other\\.anson-dev\\pg-test-1',
    ];
    expect(findProcessLeftovers(lines, root)).toEqual([]);
  });
});
