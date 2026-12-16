import type { AnsonTestGlobals } from './global-setup';

export default async function globalTeardown(): Promise<void> {
  const g = globalThis as AnsonTestGlobals;
  await g.__ANSON_EMBEDDED_PG__?.stop();
  delete g.__ANSON_EMBEDDED_PG__;
}
