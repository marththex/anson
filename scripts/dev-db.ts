// `npm run dev:db`: start the persistent embedded Postgres and print DATABASE_URL.
import { startEmbeddedPg } from './embedded-pg.js';

const pg = await startEmbeddedPg({ persistent: true });
console.log(`Embedded Postgres 17 running (data: ${pg.dir}). Press Ctrl+C to stop.`);
console.log(`DATABASE_URL=${pg.ownerUrl}`);
// Keep the process alive; SIGINT and SIGTERM are handled by startEmbeddedPg.
setInterval(() => undefined, 1 << 30);
