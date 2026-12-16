import { randomBytes } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { inspect } from 'node:util';
import {
  commandError,
  err,
  ok,
  systemClock,
  type Clock,
  type CommandError,
  type Result,
} from '../../shared/index.js';
import type { Env } from '../config.js';
import { decodeEncryptionKey, generateEncryptionKey } from './crypto.js';
import { REDACTED, registerSecret } from './redact.js';

/**
 * App-generated secrets (design 6, REQ-ACC-11).
 *
 * File: `<dataDir>/secrets.json`, JSON `{ version, encryptionKey, appDbPassword, createdAt }`.
 * Created with mode 0600 on POSIX. On Windows POSIX modes do not apply (Node only maps the
 * read-only bit), so the file is protected by the ACL of the data directory it inherits; keep the
 * data directory private to the account that runs Anson.
 */
export const SECRETS_FILE = 'secrets.json';
export const SECRETS_VERSION = 1;

const FILE_MODE = 0o600;
const DIR_MODE = 0o700;
const IS_POSIX = process.platform !== 'win32';

interface SecretsFile {
  version: number;
  encryptionKey: string;
  appDbPassword: string;
  createdAt: string;
}

/**
 * The runtime secrets. Values are in private fields and behind getters, so `JSON.stringify`,
 * `console.log` and `util.inspect` of this object show only placeholders.
 */
export class Secrets {
  readonly #encryptionKey: Buffer;
  readonly #appDbPassword: string;
  /** True when this call created `secrets.json` (it won the race). */
  readonly created: boolean;

  constructor(encryptionKey: Buffer, appDbPassword: string, created: boolean) {
    this.#encryptionKey = Buffer.from(encryptionKey);
    this.#appDbPassword = appDbPassword;
    this.created = created;
  }

  /** 32-byte AES key. Each read returns a copy. */
  get encryptionKey(): Buffer {
    return Buffer.from(this.#encryptionKey);
  }

  /** Password of the `anson_app` database role. */
  get appDbPassword(): string {
    return this.#appDbPassword;
  }

  toJSON(): Record<string, unknown> {
    return { encryptionKey: REDACTED, appDbPassword: REDACTED, created: this.created };
  }

  [inspect.custom](): string {
    return 'Secrets { encryptionKey: [redacted], appDbPassword: [redacted] }';
  }
}

function failure(message: string): CommandError {
  return commandError('internal', message);
}

/** The errno name (EPERM, EXDEV, ...), which says what failed and holds no secret. */
function errnoCode(error: unknown): string {
  const code =
    typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  return typeof code === 'string' && /^E[A-Z0-9]+$/.test(code) ? code : 'unknown error';
}

function isErrno(error: unknown, ...codes: string[]): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    'code' in error &&
    typeof error.code === 'string' &&
    codes.includes(error.code)
  );
}

function parseSecretsFile(text: string, file: string): Result<SecretsFile> {
  const corrupt = (): Result<SecretsFile> =>
    err(
      failure(
        `Secrets file ${file} is corrupt or not in the expected format. ` +
          'Restore it from a backup or move it aside to generate new secrets (stored provider ' +
          'secrets become unreadable).',
      ),
    );
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    return corrupt();
  }
  if (typeof data !== 'object' || data === null) return corrupt();
  const record = data as Record<string, unknown>;
  const { version, encryptionKey, appDbPassword, createdAt } = record;
  if (
    version !== SECRETS_VERSION ||
    typeof encryptionKey !== 'string' ||
    typeof appDbPassword !== 'string' ||
    appDbPassword.length === 0 ||
    typeof createdAt !== 'string' ||
    !decodeEncryptionKey(encryptionKey).ok
  ) {
    return corrupt();
  }
  return ok({ version, encryptionKey, appDbPassword, createdAt });
}

async function readSecretsFile(file: string): Promise<Result<SecretsFile | null>> {
  let text: string;
  try {
    text = await fs.readFile(file, 'utf8');
  } catch (error) {
    if (isErrno(error, 'ENOENT')) return ok(null);
    return err(failure(`Cannot read secrets file ${file}.`));
  }
  const parsed = parseSecretsFile(text, file);
  if (!parsed.ok) return parsed;
  if (IS_POSIX) {
    // Best effort: tighten a file that was copied or restored with looser permissions.
    await fs.chmod(file, FILE_MODE).catch(() => undefined);
  }
  return ok(parsed.value);
}

/** Flushes the directory entry so a power loss cannot lose the new file. Best effort. */
async function syncDirectory(dir: string): Promise<void> {
  try {
    const handle = await fs.open(dir, 'r');
    try {
      await handle.sync();
    } finally {
      await handle.close();
    }
  } catch {
    // Windows cannot open or sync a directory (EPERM, EISDIR); other failures are not fatal.
  }
}

const STALE_TEMP_MS = 60_000;
const TEMP_PREFIX = `.${SECRETS_FILE}.`;

/**
 * Removes temp files that a crashed start left behind (they hold a full copy of unused
 * secrets). Files younger than a minute may belong to a start in progress and are kept.
 */
async function sweepStaleTemps(dir: string, clock: Clock): Promise<void> {
  try {
    const cutoff = clock.now().getTime() - STALE_TEMP_MS;
    for (const name of await fs.readdir(dir)) {
      if (!name.startsWith(TEMP_PREFIX) || !name.endsWith('.tmp')) continue;
      const full = path.join(dir, name);
      const stat = await fs.stat(full).catch(() => undefined);
      if (stat?.isFile() && stat.mtimeMs < cutoff) await fs.rm(full, { force: true });
    }
  } catch {
    // Best effort.
  }
}

/**
 * Writes the content to a private temp file in the same directory and hard links it to the
 * final name. `link` fails with EEXIST when the file exists, so the final name only ever holds a
 * complete file and an existing file is never replaced. Returns whether this call won.
 */
async function createSecretsFile(
  dir: string,
  file: string,
  clock: Clock,
): Promise<Result<boolean>> {
  const content: SecretsFile = {
    version: SECRETS_VERSION,
    encryptionKey: generateEncryptionKey(),
    appDbPassword: randomBytes(24).toString('base64url'),
    createdAt: clock.now().toISOString(),
  };
  const temp = path.join(
    dir,
    `.${SECRETS_FILE}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`,
  );
  try {
    const handle = await fs.open(temp, 'wx', FILE_MODE);
    try {
      await handle.writeFile(`${JSON.stringify(content, null, 2)}\n`, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await fs.link(temp, file);
      await syncDirectory(dir);
      return ok(true);
    } catch (error) {
      if (isErrno(error, 'EEXIST')) return ok(false);
      return err(
        failure(
          `Cannot create ${file} (${errnoCode(error)}): the data directory must be writable and ` +
            'support hard links. Setting both ANSON_ENCRYPTION_KEY and ANSON_DB_PASSWORD avoids ' +
            'the file.',
        ),
      );
    }
  } catch (error) {
    return err(failure(`Cannot write a temporary secrets file in ${dir} (${errnoCode(error)}).`));
  } finally {
    await fs.rm(temp, { force: true }).catch(() => undefined);
  }
}

async function loadOrCreate(
  dataDir: string,
  clock: Clock,
): Promise<Result<{ file: SecretsFile; created: boolean }>> {
  const dir = path.resolve(dataDir);
  const file = path.join(dir, SECRETS_FILE);

  const existing = await readSecretsFile(file);
  if (!existing.ok) return existing;
  if (existing.value) {
    await sweepStaleTemps(dir, clock);
    return ok({ file: existing.value, created: false });
  }

  try {
    await fs.mkdir(dir, { recursive: true, mode: DIR_MODE });
  } catch {
    return err(failure(`Cannot create the data directory ${dir}.`));
  }
  await sweepStaleTemps(dir, clock);
  const created = await createSecretsFile(dir, file, clock);
  if (!created.ok) return created;

  // Read the winner, which may be another process's file.
  const winner = await readSecretsFile(file);
  if (!winner.ok) return winner;
  if (!winner.value) {
    return err(failure(`Secrets file ${file} exists but is not a readable file.`));
  }
  return ok({ file: winner.value, created: created.value });
}

/**
 * Returns the app secrets. `ANSON_ENCRYPTION_KEY` and `ANSON_DB_PASSWORD` override the file;
 * when both are set the file is not touched. Otherwise `secrets.json` in `dataDir` is read, or
 * created exclusively if absent, so processes starting together all end up with the same values.
 * Both values are registered with the redaction registry. Errors never contain secret values.
 */
export async function ensureSecrets(
  dataDir: string,
  env: Env = process.env,
  clock: Clock = systemClock,
): Promise<Result<Secrets>> {
  const envKey = env['ANSON_ENCRYPTION_KEY'] || undefined;
  const envPassword = env['ANSON_DB_PASSWORD'] || undefined;

  let fromFile: { file: SecretsFile; created: boolean } | undefined;
  if (envKey === undefined || envPassword === undefined) {
    const loaded = await loadOrCreate(dataDir, clock);
    if (!loaded.ok) return loaded;
    fromFile = loaded.value;
  }

  const keyText = envKey ?? fromFile?.file.encryptionKey ?? '';
  const key = decodeEncryptionKey(keyText);
  if (!key.ok) {
    return err(
      failure(
        envKey === undefined
          ? 'The encryption key in the secrets file is invalid.'
          : 'ANSON_ENCRYPTION_KEY must be base64 for exactly 32 bytes.',
      ),
    );
  }
  const password = envPassword ?? fromFile?.file.appDbPassword ?? '';

  registerSecret(keyText.trim());
  registerSecret(key.value.toString('base64'));
  registerSecret(key.value.toString('base64url'));
  registerSecret(password);
  return ok(new Secrets(key.value, password, fromFile?.created ?? false));
}
