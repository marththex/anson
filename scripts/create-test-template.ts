// Creates `anson_template` on the cluster in DATABASE_URL: runs the real migration runner (roles
// included) once, with the shared test password. Run by the integration global setup in a child
// process, because Jest's globalSetup cannot resolve the `.js` import specifiers of src/server.
import path from 'node:path';
import { runMigrations } from '../src/server/db/migrate.js';
import { createPool } from '../src/server/db/pool.js';
import { TEMPLATE_DB, TEST_APP_PASSWORD } from '../test/support/db-constants.js';

async function main(): Promise<void> {
  const base = process.env.DATABASE_URL;
  if (base === undefined || base === '') throw new Error('DATABASE_URL is not set');
  const admin = createPool(base, { max: 1, connectionTimeoutMillis: 120_000 });
  try {
    await admin.query(`drop database if exists ${TEMPLATE_DB} with (force)`);
    await admin.query(`create database ${TEMPLATE_DB}`);
  } finally {
    await admin.end();
  }
  const url = new URL(base);
  url.pathname = `/${TEMPLATE_DB}`;
  const result = await runMigrations({
    databaseUrl: url.toString(),
    appPassword: TEST_APP_PASSWORD,
    migrationsDir: path.join(process.cwd(), 'migrations'),
  });
  if (!result.ok) throw new Error(`template migration failed: ${result.error.message}`);
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
