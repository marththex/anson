import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { FastifyBaseLogger } from 'fastify';
import { systemClock } from '../shared/index.js';
import { createChatService } from './anson/chat.js';
import type { ChatDeps } from './anson/chat.js';
import { createWizardService } from './anson/wizard.js';
import { buildApp } from './app.js';
import { createAuth } from './auth/hook.js';
import { createSetupCode, generateSetupCode } from './auth/setup-code.js';
import { checkMigrations, createHealthProbe } from './api/health.js';
import { loadConfig } from './config.js';
import { runMigrations } from './db/migrate.js';
import { resolveMigrationsDir } from './db/migrations-dir.js';
import { createPool } from './db/pool.js';
import { runtimeDatabaseUrl } from './db/runtime-url.js';
import { printSetupCode } from './logging.js';
import { runSeedDemo } from './seed/cli.js';
import { networkConfigFromConfig } from './providers/http.js';
import { createModelRuntime } from './providers/model-client.js';
import { createProviderService, createTierFlagHandlers } from './providers/service.js';
import { redactError } from './security/redact.js';
import { createBridge } from './sse/bridge.js';
import { createSseHub } from './sse/hub.js';
import { ensureSecrets } from './security/secrets.js';

type Command = 'serve' | 'migrate' | 'seed-demo';

function fatal(message: string): never {
  process.stderr.write(`${message}\n`);
  process.exit(1);
}

function packageVersion(): string {
  try {
    const raw = readFileSync(path.join(process.cwd(), 'package.json'), 'utf8');
    const version = (JSON.parse(raw) as { version?: unknown }).version;
    return typeof version === 'string' ? version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}

async function migrate(): Promise<void> {
  const config = loadConfig();
  if (config.databaseUrl === undefined) fatal('DATABASE_URL is required for migrate.');
  const secrets = await ensureSecrets(config.dataDir, process.env, systemClock);
  if (!secrets.ok) fatal(secrets.error.message);
  const result = await runMigrations({
    databaseUrl: config.databaseUrl,
    appPassword: secrets.value.appDbPassword,
    migrationsDir: resolveMigrationsDir(),
    log: (line) => process.stdout.write(`${line}\n`),
  });
  if (!result.ok) fatal(result.error.message);
}

async function serve(): Promise<void> {
  const config = loadConfig();
  const secrets = await ensureSecrets(config.dataDir, process.env, systemClock);
  if (!secrets.ok) fatal(secrets.error.message);
  const url = runtimeDatabaseUrl(
    config.runtimeDatabaseUrl?.reveal(),
    config.databaseUrl?.reveal(),
    secrets.value.appDbPassword,
  );
  if (url === undefined) fatal('ANSON_DATABASE_URL (or DATABASE_URL) is required.');

  const pool = createPool(url);
  // The one outbound transport of the process (proxy and CA settings are read now). The provider
  // service and the agent loop (P3-20) take `models.value.client`; shutdown closes it. The two
  // handler ports record a fallback a provider forced (D4-L2, JSON schema) on the tier row.
  const models = createModelRuntime({
    network: networkConfigFromConfig(config),
    keys: secrets.value,
    ...createTierFlagHandlers({ pool, clock: systemClock }),
  });
  if (!models.ok) {
    await pool.end().catch(() => undefined);
    fatal(models.error.message);
  }
  const migrationsDir = resolveMigrationsDir();
  const state = await checkMigrations(pool, migrationsDir);
  if (!state.ok) {
    await pool.end().catch(() => undefined);
    fatal(state.error.message);
  }

  // With no human user the one-time setup code is made now, held in memory only, and printed once.
  const humans = await pool.query("SELECT 1 FROM users WHERE kind = 'human' LIMIT 1");
  const setupCode = createSetupCode(humans.rows.length === 0 ? generateSetupCode() : null);

  // Live updates: one LISTEN connection feeds the hub, which the stream route serves.
  const warn = (message: string): void => {
    process.stderr.write(`Live updates: ${message}\n`);
  };
  const hub = createSseHub({ pool, clock: systemClock, onProblem: warn });
  const bridge = createBridge({
    url,
    onBoard: (payload) => hub.handleBoard(payload),
    onControl: (payload) => hub.handleControl(payload),
    onResync: () => hub.resyncAll(),
    onProblem: warn,
  });

  const logs: { app?: FastifyBaseLogger } = {};
  const runDeps: ChatDeps = {
    pool,
    clock: systemClock,
    client: models.value.client,
    // The app's logger exists only after buildApp: ids, codes and names only reach it (run.ts).
    logger: {
      debug: (fields, message) => logs.app?.debug(fields, message),
      info: (fields, message) => logs.app?.info(fields, message),
      warn: (fields, message) => logs.app?.warn(fields, message),
      error: (fields, message) => logs.app?.error(fields, message),
    },
    logError: (info) => logs.app?.error(info, 'chat run failed unexpectedly'),
  };
  const app = buildApp({
    version: packageVersion(),
    health: createHealthProbe(pool, migrationsDir),
    logLevel: config.logLevel,
    webRoot: path.resolve(process.cwd(), 'dist', 'web'),
    trustProxy: config.trustProxy,
    publicUrl: config.publicUrl,
    allowedHosts: config.allowedHosts,
    auth: createAuth({ pool, clock: systemClock, cookieSecure: config.cookieSecure }),
    setupCode,
    sse: hub,
    chat: createChatService(runDeps),
    wizard: createWizardService(runDeps),
    providers: createProviderService({
      pool,
      clock: systemClock,
      keys: secrets.value,
      client: models.value.client,
    }),
  });
  logs.app = app.log;
  const stop = (): void => {
    // Models close alongside the app, not after it: they abort model calls in flight, which lets
    // routes that wait on one finish, so `app.close()` is not held up by a long provider call.
    // A request that arrives in between gets a plain "closed" error.
    void Promise.all([app.close(), models.value.close()])
      .then(() => bridge.stop())
      .then(() => pool.end())
      .then(() => process.exit(0))
      .catch(() => process.exit(1));
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
  await bridge.start();
  await app.listen({ host: config.host, port: config.port });
  const printed = setupCode.reveal();
  if (printed !== undefined) printSetupCode(printed);
}

async function run(command: Command): Promise<void> {
  if (command === 'migrate') return migrate();
  if (command === 'seed-demo') {
    process.exitCode = await runSeedDemo(process.argv.slice(3));
    return;
  }
  return serve();
}

const arg = process.argv[2] ?? 'serve';
if (arg !== 'serve' && arg !== 'migrate' && arg !== 'seed-demo') {
  fatal(`Unknown command "${arg}". Use serve, migrate or seed-demo.`);
}
run(arg).catch((e: unknown) => fatal(`Anson failed: ${redactError(e)}`));
