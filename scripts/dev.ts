// `npm run dev`: dev Postgres (embedded unless DATABASE_URL is set), migrations, the API server
// with reload (`tsx watch`) and the Vite dev server with an /api proxy. Ctrl+C stops everything.
// Only loopback is bound. The browser talks to Vite; Vite proxies /api to the server, keeping the
// Host header, so the server's Host and Origin rules see the Vite origin, which is also the public URL.
import { freePort, startEmbeddedPg, type EmbeddedPg } from './embedded-pg.js';
import {
  ProcessGroup,
  buildServerEnv,
  loopbackUrl,
  nodeModuleScript,
  parsePort,
  waitForHttp,
} from './dev-support.js';

// A dev-only credential, passed to the seed on purpose; the seed never defaults to it.
const DEV_DEMO_PASSWORD = 'demo-password-1';

async function main(): Promise<number> {
  const webPort = parsePort('ANSON_DEV_WEB_PORT', process.env.ANSON_DEV_WEB_PORT) ?? 5173;
  const apiPort =
    parsePort('ANSON_DEV_API_PORT', process.env.ANSON_DEV_API_PORT) ?? (await freePort());
  const group = new ProcessGroup();
  let pg: EmbeddedPg | undefined;
  let shuttingDown: Promise<void> | undefined;

  const shutdown = (): Promise<void> => {
    shuttingDown ??= (async () => {
      await group.stop();
      await pg?.stop();
    })();
    return shuttingDown;
  };
  let exitCode = 0;
  const onSignal = (): void => {
    console.log('\nStopping...');
    group.killNow(); // children first, synchronously, before the embedded-pg handler can exit
    void shutdown().finally(() => process.exit(exitCode));
  };
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
  process.on('SIGBREAK', onSignal);
  process.on('exit', () => group.killNow());
  if (process.argv.includes('--exit-on-stdin-close')) {
    // For a parent that supervises dev through a pipe: closing the pipe stops everything.
    process.stdin.on('close', onSignal);
    process.stdin.resume();
  }

  try {
    let databaseUrl = process.env.DATABASE_URL;
    if (databaseUrl === undefined || databaseUrl === '') {
      pg = await startEmbeddedPg({ persistent: true });
      databaseUrl = pg.ownerUrl;
      console.log(`Embedded Postgres 17 running (data: ${pg.dir}).`);
    } else {
      console.log('Using DATABASE_URL from the environment.');
    }
    const webUrl = loopbackUrl(webPort);
    const serverEnv = buildServerEnv(process.env, {
      databaseUrl,
      apiPort,
      publicUrl: process.env.ANSON_PUBLIC_URL ?? webUrl,
      keepAnsonEnv: true,
    });
    const tsx = nodeModuleScript('tsx', 'dist', 'cli.mjs');

    const migrate = group.spawnNode('migrate', [tsx, 'src/server/main.ts', 'migrate'], {
      env: serverEnv,
    });
    if ((await migrate.exited) !== 0) throw new Error('Migrations failed.');

    // SEED_DEMO=1: a demo board on a dev database that has no users yet (a later start finds the
    // users and skips it). Signing in: demo-alex, an Admin, with the fixed dev password.
    if (process.env.SEED_DEMO === '1') {
      const seed = group.spawnNode(
        'seed',
        [
          tsx,
          'src/server/main.ts',
          'seed-demo',
          '--anchor',
          'today',
          '--owner-admin',
          '--if-empty',
          '--password',
          DEV_DEMO_PASSWORD,
        ],
        { env: serverEnv },
      );
      if ((await seed.exited) !== 0) throw new Error('Seeding the demo board failed.');
      console.log(`Demo board: sign in as demo-alex with password ${DEV_DEMO_PASSWORD}.`);
    }

    const server = group.spawnNode('api', [tsx, 'watch', 'src/server/main.ts', 'serve'], {
      env: serverEnv,
    });
    const web = group.spawnNode('web', [nodeModuleScript('vite', 'bin', 'vite.js')], {
      env: {
        ...Object.fromEntries(
          Object.entries(process.env).filter((e): e is [string, string] => e[1] !== undefined),
        ),
        ANSON_DEV_API_PORT: String(apiPort),
        ANSON_DEV_WEB_PORT: String(webPort),
      },
    });

    const failure = Promise.race([server.exited, web.exited]).then((code) => {
      if (shuttingDown === undefined) {
        exitCode = 1;
        console.error(`A dev process exited unexpectedly (code ${String(code)}). Stopping.`);
        void shutdown().finally(() => process.exit(1));
      }
    });
    await waitForHttp(`${loopbackUrl(apiPort)}/api/health`, {
      timeoutMs: 60_000,
      stillAlive: () => !server.hasExited(),
    });
    console.log(`\nAnson dev is ready: ${webUrl}  (API on ${loopbackUrl(apiPort)})`);
    console.log('Press Ctrl+C to stop.');
    await failure;
    return exitCode;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    await shutdown();
    return 1;
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
