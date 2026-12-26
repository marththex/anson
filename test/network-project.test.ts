// The `network` Jest project (jest.config.mjs) runs the integration-folder suites that need no
// database, without the embedded-Postgres globalSetup. This keeps its file list honest: a suite in
// it must not touch the database, and a suite outside it must (else it belongs in the list).
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const DIR = path.join(process.cwd(), 'test', 'integration');
const DB_USE =
  /support\/(?:db|api-harness|proposal-fixture|seed|runs|model-tiers|proposals|board-tables|chat-tools|pipeline-commands|anson-autonomy)['"]|DATABASE_URL|createTestDb|embedded-pg/;

function networkTests(): string[] {
  const config = readFileSync(path.join(process.cwd(), 'jest.config.mjs'), 'utf8');
  const match = /const NETWORK_TESTS = \[([^\]]*)\]/.exec(config);
  expect(match).not.toBeNull();
  return [...(match?.[1] ?? '').matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
}

describe('the network Jest project', () => {
  const listed = networkTests();
  const all = readdirSync(DIR).filter((f) => f.endsWith('.int.test.ts'));

  it('lists existing suites', () => {
    expect(listed.length).toBeGreaterThan(0);
    for (const file of listed) expect(all).toContain(file);
  });

  it('lists no suite that uses the database', () => {
    const using = listed.filter((f) => DB_USE.test(readFileSync(path.join(DIR, f), 'utf8')));
    expect(using).toEqual([]);
  });

  it('leaves every suite that does not use the database to it', () => {
    const free = all.filter((f) => !DB_USE.test(readFileSync(path.join(DIR, f), 'utf8')));
    expect(free.sort()).toEqual([...listed].sort());
  });
});
