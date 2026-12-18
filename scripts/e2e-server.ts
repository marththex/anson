// Throwaway Anson for Playwright (design 2.1, 2.6): a fresh embedded Postgres and data dir under
// `.anson-dev/` (never the persistent `pg` dev data), migrations, and the built app on a free
// loopback port. Prints one machine-readable line once ready:
//   ANSON_E2E_READY {"baseUrl":"http://127.0.0.1:PORT","port":PORT,"setupCodeFile":"...","fakeLlmUrl":null}
// The setup code goes to the file named by ANSON_SETUP_CODE_FILE (default: inside the data dir).
// SIGINT, SIGTERM and process exit stop the server, Postgres and delete both dirs; leftovers from a
// hard kill are removed by the next start and reported by `npm run check:test-leftovers`.
// Playwright must wait for the ANSON_E2E_READY stdout line (webServer.wait.stdout), not the port,
// because the code file is written just after the port opens; pass a fixed --port and
// ANSON_SETUP_CODE_FILE so the spec knows them. The app is rebuilt on every start (--no-build skips).
//   tsx scripts/e2e-server.ts [--no-build] [--port N] [--setup-code-file F] [--self-test]
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { postgresCommandLines } from './check-test-leftovers.js';
import {
  ProcessGroup,
  buildServerEnv,
  extractSetupCode,
  loopbackUrl,
  parseE2eArgs,
  waitFor,
  waitForHttp,
  type E2eArgs,
} from './dev-support.js';
import { devRoot, freePort, startEmbeddedPg } from './embedded-pg.js';

export const E2E_DIR_PREFIX = 'e2e-';
const MAIN = path.join('dist', 'server', 'main.js');
const WEB_INDEX = path.join('dist', 'web', 'index.html');

/** Placeholder for the fake model server (Phase 3 fills it in): returns its base URL, or undefined. */
export function startFakeLlm(
  port: number | undefined,
): Promise<{ url: string; stop(): Promise<void> } | undefined> {
  void port; // Phase 3: bind the fake model server here
  return Promise.resolve(undefined);
}

export interface E2eServer {
  baseUrl: string;
  port: number;
  setupCode: string;
  setupCodeFile: string;
  dataDir: string;
  pgDir: string;
  fakeLlmUrl: string | undefined;
  stop(): Promise<void>;
}

function buildApp(): void {
  // npm is a .cmd on Windows, so it needs a shell; the command is a fixed string.
  execFileSync('npm run build', { shell: true, stdio: ['ignore', 'inherit', 'inherit'] });
}

/** Starts the throwaway server (Playwright globalSetup calls this and `stop()` in teardown). */
export async function startE2eServer(options: Partial<E2eArgs> = {}): Promise<E2eServer> {
  const args: E2eArgs = { ...parseE2eArgs([], process.env), ...options };
  if (args.build) buildApp(); // always by default: a stale dist/ must never be tested
  if (!existsSync(MAIN) || !existsSync(WEB_INDEX)) {
    throw new Error('The built app is missing: drop --no-build or run `npm run build`.');
  }
  const root = devRoot();
  const dataDir = path.join(root, `${E2E_DIR_PREFIX}${process.pid}`);
  const group = new ProcessGroup();
  let pgStop: (() => Promise<void>) | undefined;
  let fakeStop: (() => Promise<void>) | undefined;
  let stopped: Promise<void> | undefined;
  let pgDir = '';
  let codeFile: string | undefined;

  const removeData = (): void => {
    rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  };
  const stop = (): Promise<void> => {
    stopped ??= (async () => {
      process.off('exit', onExit);
      await group.stop();
      await fakeStop?.().catch(() => undefined);
      await pgStop?.();
      try {
        if (codeFile !== undefined) rmSync(codeFile, { force: true });
        removeData();
      } catch {
        // locked on Windows: the next start or the leftovers check reports it
      }
    })();
    return stopped;
  };
  const onExit = (): void => {
    group.killNow();
    try {
      removeData();
    } catch {
      // ignore
    }
  };
  process.on('exit', onExit);

  try {
    mkdirSync(dataDir, { recursive: true });
    const pg = await startEmbeddedPg({
      persistent: false,
      relaxedDurability: true,
      handleSignals: false,
    });
    pgStop = () => pg.stop();
    pgDir = pg.dir;

    const fake = await startFakeLlm(args.fakeLlmPort);
    if (fake) fakeStop = () => fake.stop();

    const port = args.port ?? (await freePort());
    const baseUrl = loopbackUrl(port);
    const env = buildServerEnv(process.env, {
      databaseUrl: pg.ownerUrl,
      apiPort: port,
      publicUrl: baseUrl,
      dataDir,
    });

    const migrate = group.spawnNode('migrate', [MAIN, 'migrate'], {
      env,
      forward: 'stderr',
      detached: false,
    });
    if ((await migrate.exited) !== 0) throw new Error('Migrations failed.');

    const setupCodeFile = path.resolve(args.setupCodeFile ?? path.join(dataDir, 'setup-code.txt'));
    codeFile = setupCodeFile;
    rmSync(setupCodeFile, { force: true }); // never leave a previous run's code to be read
    let captured = '';
    let setupCode: string | undefined;
    const server = group.spawnNode('server', [MAIN, 'serve'], {
      env,
      forward: 'stderr',
      detached: false, // Playwright's group SIGKILL must take the server too
      onLine: (line) => {
        if (setupCode !== undefined) return; // keep nothing after the code is found
        captured += `${line}\n`;
        setupCode = extractSetupCode(captured);
      },
    });
    await waitForHttp(`${baseUrl}/api/health`, {
      timeoutMs: 60_000,
      stillAlive: () => !server.hasExited(),
    });
    const code = await waitFor(() => setupCode, {
      timeoutMs: 10_000,
      what: 'the setup code in the server output',
      stillAlive: () => !server.hasExited(),
    });
    mkdirSync(path.dirname(setupCodeFile), { recursive: true });
    writeFileSync(setupCodeFile, `${code}\n`, { mode: 0o600 });
    return {
      baseUrl,
      port,
      setupCode: code,
      setupCodeFile,
      dataDir,
      pgDir,
      fakeLlmUrl: fake?.url,
      stop,
    };
  } catch (e) {
    await stop();
    throw e;
  }
}

/** The line Playwright (P1-27) waits for. */
export function readyLine(server: E2eServer): string {
  return `ANSON_E2E_READY ${JSON.stringify({
    baseUrl: server.baseUrl,
    port: server.port,
    setupCodeFile: server.setupCodeFile,
    fakeLlmUrl: server.fakeLlmUrl ?? null,
  })}`;
}

async function selfTest(server: E2eServer): Promise<string[]> {
  const problems: string[] = [];
  const res = await fetch(`${server.baseUrl}/api/health`);
  if (!res.ok) problems.push(`GET /api/health answered ${res.status}`);
  const fileCode = readFileSync(server.setupCodeFile, 'utf8').trim();
  if (fileCode !== server.setupCode) problems.push('setup code file does not hold the code');
  await server.stop();
  if (existsSync(server.dataDir)) problems.push(`data dir left behind: ${server.dataDir}`);
  if (existsSync(server.pgDir)) problems.push(`postgres dir left behind: ${server.pgDir}`);
  const norm = (s: string): string => s.replaceAll('\\', '/').toLowerCase();
  const pgNorm = norm(server.pgDir);
  for (const line of postgresCommandLines()) {
    if (norm(line).includes(pgNorm)) problems.push(`postgres still running: ${line}`);
  }
  return problems;
}

async function main(): Promise<void> {
  const args = parseE2eArgs(process.argv.slice(2), process.env);
  const server = await startE2eServer(args);
  if (args.selfTest) {
    const problems = await selfTest(server);
    if (problems.length > 0) {
      console.error(`e2e server self-test failed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
      process.exit(1);
    }
    console.log('e2e server self-test ok');
    return;
  }
  const shutdown = (): void => {
    void server.stop().finally(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
  process.on('SIGBREAK', shutdown);
  if (args.exitOnStdinClose) {
    process.stdin.on('close', shutdown);
    process.stdin.resume();
  }
  console.log(`Anson e2e server: ${server.baseUrl}`);
  console.log(readyLine(server));
  setInterval(() => undefined, 1 << 30);
}

if (/e2e-server\.[cm]?[jt]s$/.test(process.argv[1] ?? '')) {
  main().catch((e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  });
}
