// Jest globalSetup for the integration project: use DATABASE_URL when set (CI), otherwise start
// embedded Postgres and export its owner URL to the workers. Then migrate `anson_template` once
// and set the shared `anson_app` password once (scripts/create-test-template.ts).
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { devRoot, startEmbeddedPg } from '../../scripts/embedded-pg';
import type { EmbeddedPg } from '../../scripts/embedded-pg';
import { sweepDatabases, sweepFixtureDirs } from './sweep';

const run = promisify(execFile);

export interface AnsonTestGlobals {
  __ANSON_EMBEDDED_PG__?: EmbeddedPg;
  /** Set when the cluster is external, so teardown drops the template it created. */
  __ANSON_EXTERNAL_URL__?: string;
}

async function createTemplate(url: string): Promise<void> {
  try {
    await run(process.execPath, ['--import', 'tsx', 'scripts/create-test-template.ts'], {
      cwd: process.cwd(),
      env: { ...process.env, DATABASE_URL: url },
      timeout: 120_000,
    });
  } catch (e) {
    const stderr = (e as { stderr?: string }).stderr;
    throw new Error(`could not create anson_template: ${stderr ?? String(e)}`, { cause: e });
  }
}

export default async function globalSetup(): Promise<void> {
  const g = globalThis as AnsonTestGlobals;
  if (process.env.DATABASE_URL) {
    g.__ANSON_EXTERNAL_URL__ = process.env.DATABASE_URL;
    // Clones left by a crashed run (the cluster is a throwaway one; see docs/decisions.md).
    await sweepDatabases(process.env.DATABASE_URL, { template: false }).catch(() => undefined);
  } else {
    const pg = await startEmbeddedPg({ persistent: false, relaxedDurability: true });
    g.__ANSON_EMBEDDED_PG__ = pg;
    process.env.DATABASE_URL = pg.ownerUrl;
  }
  sweepFixtureDirs(devRoot());
  try {
    await createTemplate(process.env.DATABASE_URL);
  } catch (e) {
    await g.__ANSON_EMBEDDED_PG__?.stop();
    throw e;
  }
}
