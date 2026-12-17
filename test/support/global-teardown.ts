import { devRoot } from '../../scripts/embedded-pg';
import { sweepDatabases, sweepFixtureDirs } from './sweep';
import type { AnsonTestGlobals } from './global-setup';

export default async function globalTeardown(): Promise<void> {
  const g = globalThis as AnsonTestGlobals;
  if (g.__ANSON_EXTERNAL_URL__ !== undefined) {
    await sweepDatabases(g.__ANSON_EXTERNAL_URL__, { template: true }).catch(() => undefined);
    delete g.__ANSON_EXTERNAL_URL__;
  }
  // Embedded: stopping the cluster removes the template and every clone with its data dir.
  await g.__ANSON_EMBEDDED_PG__?.stop();
  sweepFixtureDirs(devRoot());
  delete g.__ANSON_EMBEDDED_PG__;
}
