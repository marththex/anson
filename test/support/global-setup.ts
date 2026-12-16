// Jest globalSetup for the integration project: use DATABASE_URL when set (CI), otherwise start
// embedded Postgres and export its owner URL to the workers. P1-14 adds the migrated template.
import { startEmbeddedPg } from '../../scripts/embedded-pg';
import type { EmbeddedPg } from '../../scripts/embedded-pg';

export interface AnsonTestGlobals {
  __ANSON_EMBEDDED_PG__?: EmbeddedPg;
}

export default async function globalSetup(): Promise<void> {
  if (process.env.DATABASE_URL) return;
  const pg = await startEmbeddedPg({ persistent: false });
  (globalThis as AnsonTestGlobals).__ANSON_EMBEDDED_PG__ = pg;
  process.env.DATABASE_URL = pg.ownerUrl;
}
