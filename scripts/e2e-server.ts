// Throwaway Anson for Playwright (design 2.1, 2.6): a fresh embedded Postgres and data dir under
// `.anson-dev/` (never the persistent `pg` dev data), migrations, and the built app on a free
// loopback port. Prints one machine-readable line once ready:
//   ANSON_E2E_READY {"baseUrl":"http://127.0.0.1:PORT","port":PORT,"setupCodeFile":"...","fakeLlmUrl":null}
// "fakeLlmUrl" is the fake model server's provider base URL (ends in /v1), or null: a fake starts only
// with --fake-llm-port.
// The setup code goes to the file named by ANSON_SETUP_CODE_FILE (default: inside the data dir).
// SIGINT, SIGTERM and process exit stop the server, Postgres and delete both dirs; leftovers from a
// hard kill are removed by the next start and reported by `npm run check:test-leftovers`.
// Playwright must wait for the ANSON_E2E_READY stdout line (webServer.wait.stdout), not the port,
// because the code file is written just after the port opens; pass a fixed --port and
// ANSON_SETUP_CODE_FILE so the spec knows them. The app is rebuilt on every start (--no-build skips).
//   tsx scripts/e2e-server.ts [--no-build] [--port N] [--fake-llm-port N] [--setup-code-file F] [--self-test]
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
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
import { startFakeLlm } from '../test/support/fake-llm.js';
import { devRoot, freePort, startEmbeddedPg } from './embedded-pg.js';

export const E2E_DIR_PREFIX = 'e2e-';
/** The demo board's Owner and an instance Admin. */
export const E2E_DEMO_OWNER = 'demo-alex';
const MAIN = path.join('dist', 'server', 'main.js');
const WEB_INDEX = path.join('dist', 'web', 'index.html');

/** Starts the fake model server on `port` (when given; loopback only) with a catch-all text reply, so the app
 * can reach a provider URL (`url` + `/v1`). It runs with remote control on (`PUT /__fake/scripts`, see
 * `e2e/support/fake-llm-setup.ts`), because the specs run in another process than global setup. */
export async function startE2eFakeLlm(
  port: number | undefined,
): Promise<{ url: string; stop(): Promise<void> } | undefined> {
  if (port === undefined) return undefined;
  const fake = await startFakeLlm({
    port,
    control: true,
    scripts: [{ name: 'e2e-default', reply: { text: 'Fake model reply.' } }],
  });
  return { url: fake.baseUrl, stop: () => fake.stop() };
}

export interface E2eServer {
  baseUrl: string;
  port: number;
  setupCode: string;
  setupCodeFile: string;
  dataDir: string;
  pgDir: string;
  /** The fake model server's provider base URL (`FakeLlm.baseUrl`, ending in `/v1`), or undefined when no
   * fake was requested: a fake starts only when `fakeLlmPort` is given. */
  fakeLlmUrl: string | undefined;
  /** True when the DEMO board was seeded (sign in as `E2E_DEMO_OWNER`, no setup code is needed). */
  seeded: boolean;
  /** Password of every demo user: random for each start, empty when not seeded. Never print it. */
  demoPassword: string;
  stop(): Promise<void>;
}

function buildApp(): void {
  // npm is a .cmd on Windows, so it needs a shell; the command is a fixed string.
  execFileSync('npm run build', { shell: true, stdio: ['ignore', 'inherit', 'inherit'] });
}

/**
 * Starts the throwaway server (Playwright globalSetup calls this and `stop()` in teardown).
 * `label` names a second server of the same process (`e2e-<pid>-<label>`, `pg-test-<pid>-<label>`):
 * Playwright global setup runs a fresh one for the setup wizard and a seeded one for the other specs.
 */
export async function startE2eServer(
  options: Partial<E2eArgs> & { label?: string } = {},
): Promise<E2eServer> {
  const { label, ...rest } = options;
  const args: E2eArgs = { ...parseE2eArgs([], process.env), ...rest };
  const suffix = label === undefined ? '' : `-${label}`;
  if (args.build) buildApp(); // always by default: a stale dist/ must never be tested
  if (!existsSync(MAIN) || !existsSync(WEB_INDEX)) {
    throw new Error('The built app is missing: drop --no-build or run `npm run build`.');
  }
  const root = devRoot();
  const dataDir = path.join(root, `${E2E_DIR_PREFIX}${process.pid}${suffix}`);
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
      dir: path.join(root, `pg-test-${process.pid}${suffix}`),
    });
    pgStop = () => pg.stop();
    pgDir = pg.dir;

    const fake = await startE2eFakeLlm(args.fakeLlmPort);
    if (fake) fakeStop = () => fake.stop();

    const port = args.port ?? (await freePort());
    const baseUrl = loopbackUrl(port);
    const env = buildServerEnv(process.env, {
      databaseUrl: pg.ownerUrl,
      apiPort: port,
      publicUrl: baseUrl,
      dataDir,
    });
    // The 300 requests a minute per address (design 5.3) would be spent by the whole suite. The
    // seeded server trusts the loopback sender, so each browser context names its own address in
    // X-Forwarded-For (e2e/support/auth.ts) and gets its own budget. The limit itself stays on.
    if (args.seedDemo) env.ANSON_TRUST_PROXY = '127.0.0.1';
    // A new password for every start, given to the seed and the specs only through the environment.
    const demoPassword = args.seedDemo ? randomBytes(15).toString('base64url') : '';

    const migrate = group.spawnNode('migrate', [MAIN, 'migrate'], {
      env,
      forward: 'stderr',
      detached: false,
    });
    if ((await migrate.exited) !== 0) throw new Error('Migrations failed.');

    if (args.seedDemo) {
      // The seed makes demo-alex an Admin, which closes first-run setup on this instance.
      const seed = group.spawnNode('seed', [MAIN, 'seed-demo', '--owner-admin', '--if-empty'], {
        env: { ...env, ANSON_DEMO_PASSWORD: demoPassword },
        forward: 'stderr',
        detached: false,
      });
      if ((await seed.exited) !== 0) throw new Error('Seeding the demo board failed.');
    }

    // A seeded instance has an Admin, so it prints no setup code and writes no code file.
    const setupCodeFile = args.seedDemo
      ? ''
      : path.resolve(args.setupCodeFile ?? path.join(dataDir, 'setup-code.txt'));
    if (!args.seedDemo) {
      codeFile = setupCodeFile;
      rmSync(setupCodeFile, { force: true }); // never leave a previous run's code to be read
    }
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
    let code = '';
    if (!args.seedDemo) {
      code = await waitFor(() => setupCode, {
        timeoutMs: 10_000,
        what: 'the setup code in the server output',
        stillAlive: () => !server.hasExited(),
      });
      mkdirSync(path.dirname(setupCodeFile), { recursive: true });
      writeFileSync(setupCodeFile, `${code}\n`, { mode: 0o600 });
    }
    return {
      baseUrl,
      port,
      setupCode: code,
      setupCodeFile,
      dataDir,
      pgDir,
      fakeLlmUrl: fake?.url,
      seeded: args.seedDemo,
      demoPassword,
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
  const fakeUrl = server.fakeLlmUrl;
  if (fakeUrl === undefined) problems.push('the fake model server did not start');
  else if (!fakeUrl.startsWith('http://127.0.0.1:'))
    problems.push(`fake model url is not loopback: ${fakeUrl}`);
  else {
    const models = await fetch(`${fakeUrl}/models`).catch(() => undefined);
    if (models?.ok !== true) problems.push('GET /v1/models on the fake model server failed');
  }
  const res = await fetch(`${server.baseUrl}/api/health`);
  if (!res.ok) problems.push(`GET /api/health answered ${res.status}`);
  if (!server.seeded) {
    const fileCode = readFileSync(server.setupCodeFile, 'utf8').trim();
    if (fileCode !== server.setupCode) problems.push('setup code file does not hold the code');
  }
  await server.stop();
  if (fakeUrl !== undefined && (await fetch(`${fakeUrl}/models`).catch(() => undefined))?.ok) {
    problems.push('the fake model server still answers after stop');
  }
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
  // The self-test always covers the fake model server (it must stop with the rest).
  if (args.selfTest && args.fakeLlmPort === undefined) args.fakeLlmPort = await freePort();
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
