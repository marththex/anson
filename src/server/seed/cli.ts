import { randomBytes } from 'node:crypto';
import { BOARD_KEY_PATTERN } from '../../shared/commands/boards.js';
import { systemClock } from '../../shared/index.js';
import { checkMigrations } from '../api/health.js';
import { loadConfig } from '../config.js';
import { resolveMigrationsDir } from '../db/migrations-dir.js';
import { createPool } from '../db/pool.js';
import { runtimeDatabaseUrl } from '../db/runtime-url.js';
import { validatePassword } from '../auth/password.js';
import { redactError } from '../security/redact.js';
import { ensureSecrets } from '../security/secrets.js';
import { seedDemo } from './demo.js';
import { DEFAULT_ANCHOR } from './scenario.js';

export const SEED_HELP = `Usage: npm run seed:demo -- [options]
       node dist/server/main.js seed-demo [options]

Creates one demo board with 6 members, 5 completed sprints, an active sprint at day 6 of 10 and a
backlog, through the command layer with a fake clock. Running it again on the same database does
nothing. The database comes from DATABASE_URL (or ANSON_DATABASE_URL) as for "migrate"; run the
migrations first.

Options:
  --seed <n|text>      Seed of the random generator (default 1). Same seed, same data.
  --board-key <KEY>    Board key (default DEMO): 2 to 6 capitals or digits, starting with a capital.
  --anchor <date>      YYYY-MM-DD, or "today": the active sprint is at day 6 of 10 on the Monday
                       on or before this date (default ${DEFAULT_ANCHOR}, fixed so runs are
                       reproducible; "today" makes the demo look current).
  --owner-admin        Make the demo Owner (demo-alex) an instance Admin. Needed on an instance that
                       has no Admin yet, and refused when a real Admin exists.
  --password <text>    Password of the demo users, 10 to 128 characters. Prefer the environment
                       variable ANSON_DEMO_PASSWORD: a --password argument is visible to other
                       users in the process list. Without either, a random one is made and
                       printed once.
  --if-empty           Do nothing (successfully) when the instance already has a human user.
  --force              Seed although NODE_ENV is production or real users exist. The demo accounts
                       are logins with a known password: never on data that matters.
  --help               Show this text.

The demo users sign in with their username (demo-alex, demo-priya, ...).
`;

export interface SeedArgs {
  seed: string;
  boardKey: string;
  anchor: string;
  ownerAdmin: boolean;
  password: string | undefined;
  ifEmpty: boolean;
  force: boolean;
  help: boolean;
}

/** Parses the options; a string result is the error text for the person at the terminal. */
export function parseSeedArgs(argv: readonly string[]): SeedArgs | string {
  const out: SeedArgs = {
    seed: '1',
    boardKey: 'DEMO',
    anchor: DEFAULT_ANCHOR,
    ownerAdmin: false,
    password: undefined,
    ifEmpty: false,
    force: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] as string;
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq === -1 ? arg : arg.slice(0, eq);
    const inline = eq === -1 ? undefined : arg.slice(eq + 1);
    switch (flag) {
      case '--help':
      case '-h':
        out.help = true;
        break;
      case '--owner-admin':
        out.ownerAdmin = true;
        break;
      case '--if-empty':
        out.ifEmpty = true;
        break;
      case '--force':
        out.force = true;
        break;
      case '--seed':
      case '--board-key':
      case '--password':
      case '--anchor': {
        const value = inline ?? argv[++i];
        if (value === undefined || value === '') return `${flag} needs a value.`;
        if (flag === '--seed') out.seed = value;
        else if (flag === '--board-key') out.boardKey = value;
        else if (flag === '--password') out.password = value;
        else out.anchor = value;
        break;
      }
      default:
        return `Unknown option "${arg}". Try --help.`;
    }
  }
  if (!BOARD_KEY_PATTERN.test(out.boardKey)) {
    return '--board-key must be 2 to 6 capitals or digits and start with a capital.';
  }
  return out;
}

/** The `seed-demo` command shared by `main.ts` and `scripts/seed-demo.ts`. Returns the exit code. */
export async function runSeedDemo(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>> = process.env,
): Promise<number> {
  const args = parseSeedArgs(argv);
  if (typeof args === 'string') {
    process.stderr.write(`${args}\n`);
    return 1;
  }
  if (args.help) {
    process.stdout.write(SEED_HELP);
    return 0;
  }
  const supplied = args.password ?? env.ANSON_DEMO_PASSWORD;
  if (supplied !== undefined && supplied !== '') {
    const valid = validatePassword(supplied);
    if (!valid.ok) {
      process.stderr.write(`The demo password: ${valid.error.message}\n`);
      return 1;
    }
  }
  const generated = supplied === undefined || supplied === '';
  const password = generated ? randomBytes(15).toString('base64url') : supplied;
  const config = loadConfig();
  const secrets = await ensureSecrets(config.dataDir, process.env, systemClock);
  if (!secrets.ok) {
    process.stderr.write(`${secrets.error.message}\n`);
    return 1;
  }
  const url = runtimeDatabaseUrl(
    config.runtimeDatabaseUrl?.reveal(),
    config.databaseUrl?.reveal(),
    secrets.value.appDbPassword,
  );
  if (url === undefined) {
    process.stderr.write('ANSON_DATABASE_URL (or DATABASE_URL) is required.\n');
    return 1;
  }
  const anchor =
    args.anchor === 'today' ? systemClock.now().toISOString().slice(0, 10) : args.anchor;
  const pool = createPool(url);
  try {
    const state = await checkMigrations(pool, resolveMigrationsDir());
    if (!state.ok) {
      process.stderr.write(`${state.error.message}\n`);
      return 1;
    }
    const result = await seedDemo(pool, {
      seed: args.seed,
      boardKey: args.boardKey,
      anchor,
      ownerAdmin: args.ownerAdmin,
      password,
      force: args.force,
      production: env.NODE_ENV === 'production',
      onlyIfEmpty: args.ifEmpty,
      ...(args.anchor === 'today' ? { cap: systemClock.now() } : {}),
      log: (line) => process.stdout.write(`${line}\n`),
    });
    if (!result.ok) {
      process.stderr.write(`${result.error.message}\n`);
      return 1;
    }
    const s = result.value;
    if (!s.created) {
      process.stdout.write(
        s.skipped === 'has_users'
          ? 'The instance already has users: nothing to do (--if-empty).\n'
          : `Board ${s.boardKey} already exists: nothing to do.\n`,
      );
      return 0;
    }
    process.stdout.write(
      `Seeded board ${s.boardKey} (seed ${String(s.seed)}, anchor ${s.anchor}): ${s.members} members, ` +
        `${s.sprints.completed} completed + ${s.sprints.active} active + ${s.sprints.planned} planned sprints, ` +
        `${s.items.total} items (${s.items.epics} epics, ${s.items.backlog} unstarted), ${s.events} events, ` +
        `${s.commands} commands. Clock ends at ${s.now}.\n` +
        `Sign in as ${s.owner.username} (the other demo users are demo-priya, demo-jordan, demo-sam, demo-mei, demo-luis).\n` +
        (s.usersCreated === 0
          ? 'The demo users already existed and keep their earlier password.\n'
          : generated
            ? `Password for the ${s.usersCreated} new demo users, shown once: ${s.owner.password}\n`
            : `The ${s.usersCreated} new demo users have the password you gave.\n`),
    );
    return 0;
  } catch (e) {
    process.stderr.write(`Seeding failed: ${redactError(e)}\n`);
    return 1;
  } finally {
    await pool.end().catch(() => undefined);
  }
}
