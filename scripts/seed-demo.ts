// `npm run seed:demo`: seeds the demo board (see `--help`). The work is in src/server/seed/.
import { runSeedDemo } from '../src/server/seed/cli.js';

runSeedDemo(process.argv.slice(2)).then(
  (code) => process.exit(code),
  (e: unknown) => {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(1);
  },
);
