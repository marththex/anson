import { promises as fs } from 'node:fs';
import path from 'node:path';
import {
  checksumOf,
  loadMigrationFiles,
  migrationFileName,
  resolveMigrationsDir,
} from './migrations-dir.js';

describe('checksumOf', () => {
  it('ignores CRLF versus LF but notices any other change', () => {
    const lf = checksumOf(Buffer.from('a\nb\n'));
    expect(checksumOf(Buffer.from('a\r\nb\r\n'))).toBe(lf);
    expect(checksumOf(Buffer.from('a\nb \n'))).not.toBe(lf);
    expect(checksumOf(Buffer.from('a\rb\n'))).not.toBe(lf);
    expect(lf).toMatch(/^[0-9a-f]{64}$/);
  });
});

describe('resolveMigrationsDir', () => {
  it('uses the override or <cwd>/migrations', () => {
    expect(resolveMigrationsDir({}, '/app')).toBe(path.resolve('/app', 'migrations'));
    expect(resolveMigrationsDir({ ANSON_MIGRATIONS_DIR: 'sql' }, '/app')).toBe(
      path.resolve('/app', 'sql'),
    );
    expect(resolveMigrationsDir({ ANSON_MIGRATIONS_DIR: '' }, '/app')).toBe(
      path.resolve('/app', 'migrations'),
    );
  });

  it('formats file names', () => {
    expect(migrationFileName(3, 'x')).toBe('0003_x.sql');
  });
});

describe('loadMigrationFiles', () => {
  it('returns sorted files, ignores other files and rejects version zero', async () => {
    const root = path.join(process.cwd(), '.anson-dev');
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, 'mig-unit-'));
    try {
      await fs.writeFile(path.join(dir, '0002_b.sql'), 'select 2;');
      await fs.writeFile(path.join(dir, '0001_a.sql'), 'select 1;');
      await fs.writeFile(path.join(dir, 'README.md'), 'notes');
      const result = await loadMigrationFiles(dir);
      expect(result.ok && result.value.map((f) => f.fileName)).toEqual([
        '0001_a.sql',
        '0002_b.sql',
      ]);
      await fs.writeFile(path.join(dir, '0000_zero.sql'), 'select 0;');
      const zero = await loadMigrationFiles(dir);
      expect(!zero.ok && zero.error.message).toContain('0000_zero.sql');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

describe('BOM and file name handling', () => {
  it('ignores a leading BOM in the checksum', () => {
    const plain = checksumOf(Buffer.from('select 1;\n'));
    expect(
      checksumOf(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('select 1;\n')])),
    ).toBe(plain);
  });

  it('strips the BOM from the SQL and rejects uppercase .SQL names', async () => {
    const root = path.join(process.cwd(), '.anson-dev');
    await fs.mkdir(root, { recursive: true });
    const dir = await fs.mkdtemp(path.join(root, 'mig-unit-'));
    try {
      await fs.writeFile(
        path.join(dir, '0001_a.sql'),
        Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('select 1;')]),
      );
      const ok = await loadMigrationFiles(dir);
      expect(ok.ok && ok.value[0]?.sql).toBe('select 1;');
      await fs.writeFile(path.join(dir, '0002_b.SQL'), 'select 2;');
      const bad = await loadMigrationFiles(dir);
      expect(!bad.ok && bad.error.message).toContain('0002_b.SQL');
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});
