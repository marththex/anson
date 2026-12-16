import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { commandError, err, ok } from '../../shared/index.js';
import type { Result } from '../../shared/index.js';
import type { Env } from '../config.js';

/** One migration file as read from disk. */
export interface MigrationFile {
  /** The four-digit number, as an integer. */
  version: number;
  /** The part between the number and `.sql`. */
  name: string;
  /** `NNNN_name.sql`. */
  fileName: string;
  sql: string;
  /** SHA-256 hex of the file bytes with `\r\n` normalized to `\n`. */
  checksum: string;
}

const FILE_PATTERN = /^(\d{4})_([a-z0-9]+(?:_[a-z0-9]+)*)\.sql$/;

/** `ANSON_MIGRATIONS_DIR` when set, otherwise `<cwd>/migrations` (the image's `/app/migrations`). */
export function resolveMigrationsDir(env: Env = process.env, cwd: string = process.cwd()): string {
  const override = env['ANSON_MIGRATIONS_DIR'];
  return path.resolve(cwd, override !== undefined && override !== '' ? override : 'migrations');
}

/** `0003_x.sql` for version 3 and name `x`. */
export function migrationFileName(version: number, name: string): string {
  return `${String(version).padStart(4, '0')}_${name}.sql`;
}

const BOM = Buffer.from([0xef, 0xbb, 0xbf]);

/** Drops a leading UTF-8 byte order mark, which PostgreSQL rejects as a syntax error. */
export function stripBom(bytes: Buffer): Buffer {
  return bytes.subarray(0, 3).equals(BOM) ? bytes.subarray(3) : bytes;
}

/** SHA-256 (hex) of the bytes (without a leading BOM) with `\r\n` normalized to `\n`, so a Windows
 * checkout of the same file (autocrlf) has the same checksum. The latin1 round trip keeps every
 * other byte intact. */
export function checksumOf(bytes: Buffer): string {
  const text = stripBom(bytes).toString('latin1').replace(/\r\n/g, '\n');
  return createHash('sha256').update(Buffer.from(text, 'latin1')).digest('hex');
}

/**
 * Reads every `NNNN_name.sql` file in `dir`, sorted by number. Files not ending in `.sql` (any
 * case) are ignored, but a `.sql` file that is not a regular file, with a name that does not match the pattern, or a repeated number, is an error.
 * Contiguity of the numbers is checked by the runner, not here.
 */
export async function loadMigrationFiles(dir: string): Promise<Result<MigrationFile[]>> {
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code ?? 'unknown error';
    return err(commandError('internal', `cannot read the migrations directory (${code})`));
  }
  const files: MigrationFile[] = [];
  for (const entry of entries) {
    if (!entry.name.toLowerCase().endsWith('.sql')) continue;
    if (!entry.isFile()) {
      return err(commandError('internal', `migration ${entry.name} must be a regular file`));
    }
    const match = FILE_PATTERN.exec(entry.name);
    if (match === null || match[1] === undefined || match[2] === undefined) {
      return err(
        commandError(
          'internal',
          `migration file ${entry.name} does not match NNNN_name.sql (four digits, lowercase snake name)`,
        ),
      );
    }
    const version = Number(match[1]);
    if (version < 1) {
      return err(
        commandError('internal', `migration file ${entry.name} must be numbered from 0001`),
      );
    }
    let bytes: Buffer;
    try {
      bytes = await fs.readFile(path.join(dir, entry.name));
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code ?? 'unknown error';
      return err(commandError('internal', `cannot read migration ${entry.name} (${code})`));
    }
    files.push({
      version,
      name: match[2],
      fileName: entry.name,
      sql: stripBom(bytes).toString('utf8'),
      checksum: checksumOf(bytes),
    });
  }
  files.sort((a, b) => a.version - b.version);
  for (let i = 1; i < files.length; i++) {
    const prev = files[i - 1];
    const cur = files[i];
    if (prev !== undefined && cur !== undefined && prev.version === cur.version) {
      return err(
        commandError(
          'internal',
          `migrations ${prev.fileName} and ${cur.fileName} have the same number`,
        ),
      );
    }
  }
  return ok(files);
}
