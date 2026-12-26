import { addUser, call, makeApi, newBoardInput, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';

// P3-33 (carry-over from the P2-15 review): in a key-shaped search the full-text matches that come
// after the key buckets are ordered by relevance (ts_rank, best first), then item number, and keyset
// paging over that order stays stable.

const OWNER = '33000000-0000-4000-8000-000000000001';
let db: TestDb;
let api: ApiHarness;
let owner: Session;

const get = (url: string): Promise<Res> => call(api.app, owner, 'GET', url);

interface ListBody {
  items: { key: string }[];
  nextCursor: string | null;
}

async function create(title: string): Promise<void> {
  const res = await call(api.app, owner, 'POST', '/api/boards/SRK/commands/item.create', {
    input: { type: 'task', title },
  });
  if (res.statusCode !== 200) throw new Error(`item.create: ${res.statusCode} ${res.body}`);
}

async function keys(qs: string): Promise<string[]> {
  const res = await get(`/api/boards/SRK/items?${qs}`);
  expect(res.statusCode).toBe(200);
  return res.json<ListBody>().items.map((i) => i.key);
}

beforeAll(async () => {
  db = await createTestDb();
  await addUser(db, OWNER, 'owner33');
  api = makeApi(db);
  await api.app.ready();
  owner = await signIn(db, OWNER);
  const made = await call(api.app, owner, 'POST', '/api/boards', {
    input: newBoardInput('SRK'),
  });
  expect(made.statusCode).toBe(201);
  await create('Handle the 4 page'); // SRK-1: one mention
  await create('4 4 4 4 4 4 4 4'); // SRK-2: many mentions, so more relevant
  await create('Something else'); // SRK-3: no match
  await create('Fourth item'); // SRK-4: the exact key for "4"
  await create('Another 4 here and 4 there'); // SRK-5: two mentions
}, 120_000);

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('key search with full-text matches', () => {
  it('lists the exact key first, then full-text matches by relevance, then by number', async () => {
    // By number alone this would be SRK-4, SRK-1, SRK-2, SRK-5.
    expect(await keys('q=4')).toEqual(['SRK-4', 'SRK-2', 'SRK-5', 'SRK-1']);
  });

  it('pages in the same order as the unpaged list', async () => {
    const unpaged = await keys('q=4');
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const res: Res = await get(
        `/api/boards/SRK/items?q=4&limit=1${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      expect(res.statusCode).toBe(200);
      const page = res.json<ListBody>();
      seen.push(...page.items.map((i) => i.key));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(unpaged);
  });
});
