// Starts a throwaway embedded Postgres in its own process and prints `READY <ownerUrl>`. It stops
// (and deletes its data) when stdin closes. Integration tests that must change cluster-wide state
// (the `anson_app` password and attributes) use this instead of the shared cluster. A child process is needed
// because Jest's module system cannot load the ESM-only embedded-postgres package.
import { startEmbeddedPg } from './embedded-pg.js';

async function main(): Promise<void> {
  const dir = process.argv[2];
  const pg = await startEmbeddedPg({
    persistent: false,
    relaxedDurability: true,
    ...(dir ? { dir } : {}),
  });
  process.stdout.write(`READY ${pg.ownerUrl}\n`);
  process.stdin.resume();
  await new Promise<void>((resolve) => process.stdin.once('end', resolve).once('close', resolve));
  await pg.stop();
}

main().then(
  () => process.exit(0),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
