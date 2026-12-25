import { randomUUID } from 'node:crypto';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { isBlocked } from '../../src/server/domain/rules';
import { systemClock } from '../../src/shared/clock';
import { createTestDb } from '../support/db';
import { withRun } from '../support/runs';
import type { TestDb } from '../support/db';
import {
  addUser,
  boardDigest,
  call,
  comparable,
  errorOf,
  makeApi,
  newBoardInput,
  signIn,
} from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';

// P2-15: the read routes for items (list, search, detail, history), sprints and the events feed.

const U = {
  owner: '17000000-0000-4000-8000-000000000001',
  member: '17000000-0000-4000-8000-000000000002',
  viewer: '17000000-0000-4000-8000-000000000003',
  stranger: '17000000-0000-4000-8000-000000000004',
};
const ANSON_ID = '00000000-0000-4000-8000-00000000a501';

let db: TestDb;
let api: ApiHarness;
const S = {} as Record<keyof typeof U, Session>;
let boardId: string;
let otherBoardId: string;
let cols: { id: string; name: string; statusGroup: string }[];
let epicId: string;
const ids = {} as Record<string, string>; // item key -> id
let sprint1: string;
let sprint2: string;

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(api.app, s, 'POST', url, body);
const board = (path = ''): string => `/api/boards/RDA${path}`;

async function applied<T = Record<string, unknown>>(
  s: Session,
  key: string,
  name: string,
  input: unknown,
): Promise<T> {
  const res = await post(s, `/api/boards/${key}/commands/${name}`, { input });
  if (res.statusCode !== 200) throw new Error(`${name}: ${res.statusCode} ${res.body}`);
  return res.json<{ value: T }>().value;
}

interface ListBody {
  items: { key: string; blocked: boolean; sprintId: string | null; [k: string]: unknown }[];
  nextCursor: string | null;
}
async function list(qs = '', s: Session = S.member): Promise<ListBody> {
  const res = await get(s, `${board('/items')}${qs === '' ? '' : `?${qs}`}`);
  if (res.statusCode !== 200) throw new Error(`items?${qs}: ${res.statusCode} ${res.body}`);
  return res.json<ListBody>();
}
const keys = async (qs: string): Promise<string[]> => (await list(qs)).items.map((i) => i.key);
const key = (n: number): string => `RDA-${n}`;
const versionOf = async (k: string): Promise<number> =>
  (await get(S.member, board(`/items/${k}`))).json<{ item: { version: number } }>().item.version;
const colId = (group: string): string => cols.find((c) => c.statusGroup === group)?.id ?? '';

async function newItem(input: Record<string, unknown>): Promise<string> {
  const v = await applied<{ itemId: string; key: string }>(S.member, 'RDA', 'item.create', input);
  ids[v.key] = v.itemId;
  return v.key;
}

beforeAll(async () => {
  db = await createTestDb();
  await addUser(db, U.owner, 'owner17');
  await addUser(db, U.member, 'member17');
  await addUser(db, U.viewer, 'viewer17');
  await addUser(db, U.stranger, 'stranger17');
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);

  const created = await post(S.owner, '/api/boards', { input: newBoardInput('RDA') });
  boardId = created.json<{ value: { boardId: string } }>().value.boardId;
  await applied(S.owner, 'RDA', 'member.add', { userId: U.member, role: 'member' });
  await applied(S.owner, 'RDA', 'member.add', { userId: U.viewer, role: 'viewer' });
  const other = await post(S.stranger, '/api/boards', { input: newBoardInput('OTH') });
  otherBoardId = other.json<{ value: { boardId: string } }>().value.boardId;
  await applied(S.stranger, 'OTH', 'item.create', { type: 'story', title: 'secret other item' });
  cols = (await get(S.member, board())).json<{ columns: typeof cols }>().columns;

  // RDA-1 epic, RDA-2 and RDA-3 stories under it, RDA-4 bug, RDA-5 task, RDA-6..17 fillers.
  await newItem({
    type: 'epic',
    title: 'Authentication epic',
    description: 'All password and login work',
  });
  epicId = ids[key(1)] as string;
  await newItem({
    type: 'story',
    title: 'Login with password',
    description: 'Users sign in using a credential flow',
    labels: ['auth', 'web'],
    points: 3,
    priority: 'high',
    parentId: epicId,
    assigneeId: U.member,
    criteria: [{ text: 'Shows an error' }, { text: 'Remembers the user', done: true }],
  });
  await newItem({
    type: 'story',
    title: 'Reset password email',
    labels: ['auth'],
    priority: 'low',
    parentId: epicId,
  });
  await newItem({ type: 'bug', title: 'Crash on logout', points: 1, priority: 'highest' });
  await newItem({ type: 'task', title: 'Write docs' });
  for (let n = 6; n <= 17; n += 1) await newItem({ type: 'task', title: `Filler ${n}` });

  // Text that looks like keys or numbers must still be found as text.
  await applied(S.member, 'RDA', 'item.update', {
    itemId: ids[key(5)],
    expectedVersion: await versionOf(key(5)),
    changes: { title: 'Write docs for the 404 page', description: 'Handle the utf-8 BOM' },
  });
  sprint1 = (
    await applied<{ sprintId: string }>(S.member, 'RDA', 'sprint.create', {
      name: 'Planning',
      startDate: '2027-03-01',
      endDate: '2027-03-12',
    })
  ).sprintId;
  sprint2 = (
    await applied<{ sprintId: string }>(S.member, 'RDA', 'sprint.create', {
      startDate: '2027-03-15',
      endDate: '2027-03-26',
    })
  ).sprintId;
  for (const n of [2, 3, 4]) {
    await applied(S.member, 'RDA', 'item.setSprint', {
      itemId: ids[key(n)],
      expectedVersion: await versionOf(key(n)),
      sprintId: sprint1,
    });
  }
  await applied(S.member, 'RDA', 'item.update', {
    itemId: ids[key(4)],
    expectedVersion: await versionOf(key(4)),
    changes: { blockedReason: 'waiting for the vendor' },
  });
  // RDA-5 blocks RDA-3; RDA-2 relates to RDA-3.
  await applied(S.member, 'RDA', 'item.link', {
    fromItemId: ids[key(5)],
    toItemId: ids[key(3)],
    type: 'blocks',
  });
  await applied(S.member, 'RDA', 'item.link', {
    fromItemId: ids[key(2)],
    toItemId: ids[key(3)],
    type: 'relates',
  });
  // RDA-17 is archived.
  await applied(S.member, 'RDA', 'item.archive', {
    itemId: ids[key(17)],
    expectedVersion: await versionOf(key(17)),
  });
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('GET /items: the list and its shape', () => {
  it('returns {items, nextCursor} in backlog order, without archived items, with no-store', async () => {
    const res = await get(S.viewer, board('/items'));
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<ListBody>();
    expect(body.nextCursor).toBeNull();
    expect(body.items.map((i) => i.key)).toEqual(Array.from({ length: 16 }, (_, n) => key(n + 1)));
    const login = body.items.find((i) => i.key === key(2));
    expect(login).toMatchObject({
      id: ids[key(2)],
      type: 'story',
      title: 'Login with password',
      points: 3,
      priority: 'high',
      labels: ['auth', 'web'],
      sprintId: sprint1,
      statusGroup: 'todo',
      parent: { id: epicId, key: key(1), title: 'Authentication epic', type: 'epic' },
      assignee: { id: U.member, username: 'member17' },
      blocked: false,
      archived: false,
      criteria: { done: 1, total: 2 },
    });
    expect(JSON.stringify(body)).not.toMatch(/secret other|OTH-|"email"/);
    // The list stays light: no description.
    expect(login).not.toHaveProperty('description');
  });

  it('shows the blocked flag by the one rule: a reason, or an open blocker that is not done', async () => {
    const blocked = (await list('blocked=true')).items.map((i) => i.key);
    expect(blocked).toEqual([key(3), key(4)]);
    expect(await keys('blocked=false')).not.toEqual(expect.arrayContaining([key(3)]));
    expect((await list('blocked=false')).items).toHaveLength(14);
    // Finishing the blocker unblocks RDA-3; RDA-4 keeps its reason.
    await applied(S.member, 'RDA', 'item.move', {
      itemId: ids[key(5)],
      expectedVersion: await versionOf(key(5)),
      columnId: colId('done'),
    });
    expect(await keys('blocked=true')).toEqual([key(4)]);
    // Clearing the reason unblocks RDA-4.
    await applied(S.member, 'RDA', 'item.update', {
      itemId: ids[key(4)],
      expectedVersion: await versionOf(key(4)),
      changes: { blockedReason: null },
    });
    expect(await keys('blocked=true')).toEqual([]);
    // Moving the blocker back re-blocks RDA-3.
    await applied(S.member, 'RDA', 'item.move', {
      itemId: ids[key(5)],
      expectedVersion: await versionOf(key(5)),
      columnId: colId('todo'),
    });
    expect(await keys('blocked=true')).toEqual([key(3)]);
    // An archived blocker does not block.
    await applied(S.member, 'RDA', 'item.archive', {
      itemId: ids[key(5)],
      expectedVersion: await versionOf(key(5)),
    });
    expect(await keys('blocked=true')).toEqual([]);
    await applied(S.member, 'RDA', 'item.unarchive', {
      itemId: ids[key(5)],
      expectedVersion: await versionOf(key(5)),
    });
    expect(await keys('blocked=true')).toEqual([key(3)]);
    // Restore the fixture reason for the tests below.
    await applied(S.member, 'RDA', 'item.update', {
      itemId: ids[key(4)],
      expectedVersion: await versionOf(key(4)),
      changes: { blockedReason: 'waiting for the vendor' },
    });
  });

  it('gives the same blocked answer on the list and on the item detail (one rule, two forms)', async () => {
    const all = (await list('archived=true&limit=200')).items;
    expect(all).toHaveLength(17);
    for (const item of all) {
      const detail = (await get(S.member, board(`/items/${item.key}`))).json<{
        item: { blocked: boolean };
      }>().item;
      expect([item.key, detail.blocked]).toEqual([item.key, item.blocked]);
    }
    // And the domain function agrees with what both say.
    expect(isBlocked('waiting', [])).toBe(true);
    expect(isBlocked(null, [{ statusGroup: 'todo' }])).toBe(true);
    expect(isBlocked(null, [{ statusGroup: 'done' }])).toBe(false);
  });
});

describe('GET /items: filters', () => {
  it('filters by type, priority, label, assignee and column, and ANDs them', async () => {
    expect(await keys('type=epic')).toEqual([key(1)]);
    expect(await keys('type=story')).toEqual([key(2), key(3)]);
    expect(await keys('type=bug,epic')).toEqual([key(1), key(4)]);
    expect(await keys('priority=high')).toEqual([key(2)]);
    expect(await keys('priority=low,highest')).toEqual([key(3), key(4)]);
    expect(await keys('label=auth')).toEqual([key(2), key(3)]);
    expect(await keys('label=auth,web')).toEqual([key(2)]);
    expect(await keys(`assignee=${U.member}`)).toEqual([key(2)]);
    expect(await keys('assignee=me')).toEqual([key(2)]);
    expect((await list('assignee=me', S.owner)).items).toEqual([]);
    expect((await list('assignee=none')).items).toHaveLength(15);
    expect((await list(`column=${colId('todo')}`)).items).toHaveLength(16);
    expect(await keys(`column=${colId('done')}`)).toEqual([]);
    expect(await keys('type=story&label=auth&priority=low')).toEqual([key(3)]);
    expect(await keys('type=bug&label=auth')).toEqual([]);
  });

  it('filters by sprint (id, none, active) and by epic', async () => {
    expect(await keys(`sprint=${sprint1}`)).toEqual([key(2), key(3), key(4)]);
    expect(await keys(`sprint=${sprint2}`)).toEqual([]);
    expect((await list('sprint=none')).items).toHaveLength(13);
    expect(await keys('sprint=active')).toEqual([]);
    expect(await keys(`epic=${key(1)}`)).toEqual([key(2), key(3)]);
    expect(await keys('epic=rda-1')).toEqual([key(2), key(3)]);
    // An unknown epic matches nothing; a key of another board matches nothing and leaks nothing.
    expect(await keys('epic=RDA-999')).toEqual([]);
    expect(await keys('epic=OTH-1')).toEqual([]);
  });

  it('shows archived items only on request', async () => {
    expect(await keys('archived=false')).not.toContain(key(17));
    expect(await keys('archived=true')).toContain(key(17));
    expect((await list('archived=true')).items).toHaveLength(17);
    expect(await keys('archived=only')).toEqual([key(17)]);
    expect((await list('archived=only')).items[0]).toMatchObject({ archived: true });
  });

  it('treats an archived sprint as no sprint', async () => {
    const { rows } = await db.owner.query<{ id: string }>(
      `insert into sprints (board_id, number, name, start_date, end_date)
       values ($1, 90, 'Archived', '2028-01-03', '2028-01-14') returning id::text as id`,
      [boardId],
    );
    const archivedSprint = rows[0]?.id as string;
    await db.owner.query('update sprints set archived_at = now() where id = $1', [archivedSprint]);
    await db.owner.query('update items set sprint_id = $2 where id = $1', [
      ids[key(6)],
      archivedSprint,
    ]);
    try {
      const six = (await list('sprint=none&limit=200')).items.find((i) => i.key === key(6));
      expect(six?.sprintId).toBeNull();
      expect(await keys(`sprint=${archivedSprint}`)).toEqual([]);
      const detail = await get(S.member, board(`/items/${key(6)}`));
      expect(detail.json<{ item: { sprintId: unknown; sprint: unknown } }>().item).toMatchObject({
        sprintId: null,
        sprint: null,
      });
      expect((await get(S.member, board(`/sprints/${archivedSprint}`))).statusCode).toBe(404);
      const sprints = await get(S.member, board('/sprints'));
      expect(sprints.body).not.toContain(archivedSprint);
    } finally {
      await db.owner.query('update items set sprint_id = null where id = $1', [ids[key(6)]]);
    }
  });

  it('refuses unknown parameters and bad values with 422 and field paths', async () => {
    for (const qs of [
      'type=nope',
      'priority=urgent',
      'assignee=bob',
      'sprint=bob',
      'column=1',
      'epic=nonsense',
      'blocked=maybe',
      'archived=2',
      'label=has%20space',
      'zzz=1',
      'limit=0',
      'limit=201',
      'limit=abc',
      'limit=-1',
      'q=' + 'a'.repeat(201),
      'type=story&type=bug',
    ]) {
      const res = await get(S.member, `${board('/items')}?${qs}`);
      expect([qs, res.statusCode]).toEqual([qs, 422]);
      expect(errorOf(res).code).toBe('validation_failed');
      expect(errorOf(res).fields?.length).toBeGreaterThan(0);
    }
  });
});

describe('GET /items: search', () => {
  it('matches a key exactly first, then by prefix, case-insensitively', async () => {
    expect(await keys('q=RDA-12')).toEqual([key(12)]);
    expect(await keys('q=rda-1')).toEqual([
      key(1),
      key(10),
      key(11),
      key(12),
      key(13),
      key(14),
      key(15),
      key(16),
    ]);
    expect(await keys('q=rda-2')).toEqual([key(2)]);
    // RDA-5 follows as a text match: its title holds '404', which starts with 4.
    expect(await keys('q=%20Rda-4%20')).toEqual([key(4), key(5)]);
    expect(await keys('q=rda-')).toHaveLength(16);
    expect(await keys('q=12')).toEqual([key(12)]);
    expect(await keys('q=zzz-1')).toEqual([]);
    // Key-shaped or numeric text is also searched as text, after the key matches.
    expect(await keys('q=404')).toEqual([key(5)]);
    expect(await keys('q=utf-8')).toEqual([key(5)]);
    expect(await keys('q=4')).toEqual([key(4), key(5)]); // exact key, then the text match '404'
    expect(await keys('q=rda-5')).toEqual([key(5)]);
    // Exact key leads, then the others by number.
    expect((await keys('q=rda-1&archived=true'))[0]).toBe(key(1));
  });

  it('finds items by a partial word in the title and the description (word:*)', async () => {
    expect(await keys('q=authen')).toEqual([key(1)]);
    expect(await keys('q=passw')).toEqual([key(1), key(2), key(3)]);
    expect(await keys('q=cred')).toEqual([key(2)]); // description only
    expect(await keys('q=LOGOU')).toEqual([key(4)]);
    expect(await keys('q=reset%20pass')).toEqual([key(3)]); // both tokens
    expect(await keys('q=password%20crash')).toEqual([]);
    expect(await keys('q=nothingmatches')).toEqual([]);
    // The text search composes with filters and pages.
    expect(await keys('q=passw&type=story')).toEqual([key(2), key(3)]);
    expect(await keys('q=filler&sprint=none&limit=3')).toEqual([key(6), key(7), key(8)]);
  });

  it('answers 200 with sane results (or 422) for hostile search text, and changes nothing', async () => {
    const before = await boardDigest(db);
    const hostile = [
      "'",
      "''; drop table items; --",
      "' OR '1'='1",
      '&',
      '|',
      '!',
      '(',
      ')',
      ':*',
      '<->',
      '&|!():*<->',
      'a & b | !c <-> (d):*',
      '*:*',
      '\\',
      '\\\\\\',
      'back\\slash',
      '"',
      '"quoted"',
      '%',
      '%%',
      '%00',
      'a%00b',
      '%ED%A0%80', // a lone surrogate encoded as UTF-8 bytes (invalid)
      '%FF%FE',
      '%E0%A4%A',
      '_',
      '\u202e',
      '😀'.repeat(60),
      'a'.repeat(200),
      'word '.repeat(40).trim(),
      'x'.repeat(100) + ':*',
      '-'.repeat(200),
      '12345678901234567890',
      'rda-99999999999999999999',
      'to_tsquery',
      "'a':*AB",
      '/* */ --',
    ];
    for (const text of hostile) {
      const encoded =
        text.includes('%') && /%[0-9A-F]{2}|%$/i.test(text) ? text : encodeURIComponent(text);
      const res = await get(S.member, `${board('/items')}?q=${encoded}`);
      expect([text, [200, 422].includes(res.statusCode)]).toEqual([text, true]);
      if (res.statusCode === 200) {
        const body = res.json<ListBody>();
        expect(Array.isArray(body.items)).toBe(true);
        expect(body.items.length).toBeLessThanOrEqual(16);
        expect(JSON.stringify(body)).not.toContain('secret other');
      }
    }
    // A lone surrogate through the inject query object.
    const lone = await api.app.inject({
      method: 'GET',
      url: board('/items'),
      query: { q: 'pass\ud800word' },
      headers: { host: 'localhost:3000', cookie: S.member.cookie },
    });
    expect(lone.statusCode).toBe(200);
    // Over the cap is a 422 naming q.
    const long = await get(S.member, `${board('/items')}?q=${'a'.repeat(5000)}`);
    expect(long.statusCode).toBe(422);
    expect(errorOf(long).fields?.map((f) => f.path)).toContain('q');
    // Text with only operators finds nothing; empty text finds everything.
    expect(await keys('q=%26%7C%21')).toEqual([]);
    expect(await keys('q=')).toHaveLength(16);
    expect(await boardDigest(db)).toEqual(before);
    const { rows } = await db.owner.query<{ n: string }>('select count(*) as n from items');
    expect(Number(rows[0]?.n)).toBe(18);
  });
});

describe('cursor pagination', () => {
  it('pages through the list with {items, nextCursor} and covers every item once', async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    let pages = 0;
    do {
      const qs: string = `limit=5${cursor === null ? '' : `&cursor=${cursor}`}`;
      const page: ListBody = await list(qs);
      seen.push(...page.items.map((i) => i.key));
      cursor = page.nextCursor;
      pages += 1;
      expect(page.items.length).toBeLessThanOrEqual(5);
    } while (cursor !== null);
    expect(pages).toBe(4);
    expect(seen).toEqual(await keys('limit=200'));
    expect(new Set(seen).size).toBe(16);
    // A page that ends exactly at the end has no cursor.
    expect((await list('limit=16')).nextCursor).toBeNull();
    expect((await list('limit=15')).nextCursor).not.toBeNull();
  });

  it('pages a key search in the same order as the unpaged one', async () => {
    const unpaged = await keys('q=rda-1');
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const page: ListBody = await list(
        `q=rda-1&limit=3${cursor === null ? '' : `&cursor=${cursor}`}`,
      );
      seen.push(...page.items.map((i) => i.key));
      cursor = page.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(unpaged);
  });

  it('pages key-then-text results in the same order as the unpaged search', async () => {
    for (const q of ['4', 'rda-1', '1']) {
      const unpaged = await keys(`q=${q}`);
      const seen: string[] = [];
      let cursor: string | null = null;
      do {
        const page: ListBody = await list(
          `q=${q}&limit=1${cursor === null ? '' : `&cursor=${cursor}`}`,
        );
        seen.push(...page.items.map((i) => i.key));
        cursor = page.nextCursor;
      } while (cursor !== null);
      expect([q, seen]).toEqual([q, unpaged]);
    }
  });

  it('ties a cursor to the filters and search text it was made under', async () => {
    const plain = (await list('limit=2')).nextCursor as string;
    const search = (await list('q=rda-1&limit=2')).nextCursor as string;
    const typed = (await list('type=task&limit=2')).nextCursor as string;
    for (const [qs, cursor] of [
      ['type=task', plain],
      ['', search],
      ['q=rda-1', plain],
      ['q=rda-1', typed],
      ['type=task,bug', typed],
      ['type=task&archived=true', typed],
      ['type=task&label=auth', typed],
    ] as const) {
      const res = await get(
        S.member,
        `${board('/items')}?${qs}${qs === '' ? '' : '&'}cursor=${cursor}`,
      );
      expect([qs, res.statusCode]).toEqual([qs, 422]);
      expect(errorOf(res).fields?.map((f) => f.path)).toContain('cursor');
    }
    // The same filters (in another order, with another limit) keep working.
    const ok = await get(S.member, `${board('/items')}?limit=5&type=task&cursor=${typed}`);
    expect(ok.statusCode).toBe(200);
    const evCursor = (await get(S.member, board('/events?actor=user&limit=1'))).json<ListBody>()
      .nextCursor;
    for (const qs of ['actor=anson', 'type=item.created', '']) {
      const res = await get(
        S.member,
        `${board('/events')}?${qs}${qs === '' ? '' : '&'}cursor=${evCursor}`,
      );
      expect([qs, res.statusCode]).toEqual([qs, 422]);
    }
    expect(
      (await get(S.member, `${board('/events')}?actor=user&cursor=${evCursor}`)).statusCode,
    ).toBe(200);
    const spCursor = (await get(S.member, board('/sprints?state=planned&limit=1'))).json<ListBody>()
      .nextCursor;
    expect(spCursor).not.toBeNull();
    expect((await get(S.member, `${board('/sprints')}?cursor=${spCursor}`)).statusCode).toBe(422);
    expect(
      (await get(S.member, `${board('/sprints')}?state=planned&cursor=${spCursor}`)).statusCode,
    ).toBe(200);
  });

  it('answers 422, never 500, for a forged position that no cast could take', async () => {
    const forge = (cursor: string, p: Record<string, unknown>): string => {
      const body = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')) as {
        p: Record<string, unknown>;
      };
      return Buffer.from(JSON.stringify({ ...body, p: { ...body.p, ...p } })).toString('base64url');
    };
    const itemCursor = (await list('limit=2')).nextCursor as string;
    const sprintCursor = (await get(S.member, board('/sprints?limit=1'))).json<ListBody>()
      .nextCursor as string;
    const eventCursor = (await get(S.member, board('/events?limit=1'))).json<ListBody>()
      .nextCursor as string;
    const historyCursor = (
      await get(S.member, board(`/items/${key(2)}/history?limit=1`))
    ).json<ListBody>().nextCursor as string;
    const cases: [string, string, Record<string, unknown>[]][] = [
      [
        board('/items'),
        itemCursor,
        [
          { b: -1 },
          { b: 3 },
          { b: '0' },
          { b: 0.5 },
          { o: 'a'.repeat(81) },
          { o: 'a b' },
          { o: 5 },
          { o: "'" },
          { i: 'x' },
          { i: 123 },
          { i: null },
          { z: 1 },
        ],
      ],
      [
        board('/sprints'),
        sprintCursor,
        [
          { d: '2027-02-30' },
          { d: '2027-13-45' },
          { d: '0000-01-01' },
          { d: '0999-12-31' },
          { d: '9999-99-99' },
          { d: '2027-1-1' },
          { d: '2027-00-10' },
          { d: '2027-04-31' },
          { d: 20270101 },
          { n: 0 },
          { n: -1 },
          { n: 2147483648 },
          { n: 1.5 },
          { n: '1' },
          { n: 1e300 },
        ],
      ],
      [
        board('/events'),
        eventCursor,
        [
          { id: 0 },
          { id: -1 },
          { id: 1.5 },
          { id: 2 ** 53 },
          { id: 1e300 },
          { id: '5' },
          { id: null },
        ],
      ],
      [
        board(`/items/${key(2)}/history`),
        historyCursor,
        [{ id: 0 }, { id: -1 }, { id: 1.5 }, { id: 2 ** 53 }, { id: 'x' }],
      ],
    ];
    for (const [url, cursor, forgeries] of cases) {
      // The untouched cursor works; every forgery is 422.
      expect([url, (await get(S.member, `${url}?cursor=${cursor}`)).statusCode]).toEqual([
        url,
        200,
      ]);
      for (const p of forgeries) {
        const res = await get(S.member, `${url}?cursor=${forge(cursor, p)}`);
        expect([url, JSON.stringify(p), res.statusCode]).toEqual([url, JSON.stringify(p), 422]);
        expect(errorOf(res).fields?.map((f) => f.path)).toContain('cursor');
      }
    }
    // A real but valid date forged into a sprint cursor is fine (200): it only moves the position.
    expect(
      (
        await get(
          S.member,
          `${board('/sprints')}?cursor=${forge(sprintCursor, { d: '2027-02-28' })}`,
        )
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await get(
          S.member,
          `${board('/sprints')}?cursor=${forge(sprintCursor, { d: '2028-02-29' })}`,
        )
      ).statusCode,
    ).toBe(200);
  });

  it('answers 422 for a tampered, foreign or misplaced cursor, never 500, and leaks no rows', async () => {
    const first = await list('limit=2');
    const good = first.nextCursor as string;
    const bad = [
      'garbage',
      'A'.repeat(500),
      '%00',
      Buffer.from('{"v":1}').toString('base64url'),
      Buffer.from('[1,2]').toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, k: 'items', b: boardId, p: { b: 0, o: "'; --", i: 'x' } }),
      ).toString('base64url'),
      Buffer.from(
        JSON.stringify({ v: 1, k: 'items', b: boardId, p: { b: 5, o: 'a', i: randomUUID() } }),
      ).toString('base64url'),
      // a good cursor with one character changed in the middle
      good.slice(0, 10) + (good[10] === 'A' ? 'B' : 'A') + good.slice(11),
    ];
    for (const cursor of bad) {
      const res = await get(S.member, `${board('/items')}?cursor=${cursor}`);
      expect([cursor.slice(0, 20), res.statusCode]).toEqual([cursor.slice(0, 20), 422]);
      expect(errorOf(res).fields?.map((f) => f.path)).toContain('cursor');
      expect(res.body).not.toContain('secret other');
    }
    // A cursor made on another board: refused, and the page holds only this board's rows.
    const foreign = (await get(S.stranger, '/api/boards/OTH/items?limit=1')).json<ListBody>();
    expect(foreign.nextCursor).toBeNull();
    const otherCursor = Buffer.from(
      JSON.stringify({ v: 1, k: 'items', b: otherBoardId, p: { b: 0, o: '1', i: randomUUID() } }),
    ).toString('base64url');
    const crossed = await get(S.member, `${board('/items')}?cursor=${otherCursor}`);
    expect(crossed.statusCode).toBe(422);
    // A cursor of another list kind is refused too.
    const feed = (await get(S.member, board('/events?limit=1'))).json<ListBody>();
    expect(feed.nextCursor).not.toBeNull();
    for (const url of [
      `${board('/items')}?cursor=${feed.nextCursor}`,
      `${board('/sprints')}?cursor=${feed.nextCursor}`,
      `${board('/events')}?cursor=${good}`,
    ]) {
      expect((await get(S.member, url)).statusCode).toBe(422);
    }
    // A well-formed forged cursor stays inside the board: it only moves the position.
    const forged = JSON.parse(Buffer.from(good, 'base64url').toString('utf8')) as {
      p: Record<string, unknown>;
    };
    forged.p = { b: 0, o: '0', i: randomUUID() };
    const moved = await get(
      S.member,
      `${board('/items')}?cursor=${Buffer.from(JSON.stringify(forged)).toString('base64url')}`,
    );
    expect(moved.statusCode).toBe(200);
    expect(moved.body).not.toContain('secret other');
  });
});

describe('GET /items/:itemKey', () => {
  it('returns criteria, links in both directions with inverse labels, comments and the blocked flag', async () => {
    const res = await get(S.viewer, board(`/items/${key(3)}`));
    expect(res.statusCode).toBe(200);
    const { item } = res.json<{
      item: {
        id: string;
        key: string;
        blocked: boolean;
        description: string;
        childCount: number;
        links: {
          type: string;
          direction: string;
          label: string;
          item: { key: string; statusGroup: string };
        }[];
        createdBy: { id: string };
      };
    }>();
    expect(item).toMatchObject({ id: ids[key(3)], key: key(3), blocked: true });
    expect(item.createdBy.id).toBe(U.member);
    expect(item.links.map((l) => [l.type, l.direction, l.label, l.item.key])).toEqual([
      ['blocks', 'incoming', 'is blocked by', key(5)],
      ['relates', 'incoming', 'relates to', key(2)],
    ]);
    // The other side sees the same links the other way round.
    const two = (await get(S.viewer, board(`/items/${key(2)}`))).json<{ item: typeof item }>();
    expect(two.item.links.map((l) => [l.direction, l.label, l.item.key])).toEqual([
      ['outgoing', 'relates to', key(3)],
    ]);
    const five = (await get(S.viewer, board(`/items/${key(5)}`))).json<{ item: typeof item }>();
    expect(five.item.links.map((l) => [l.direction, l.label, l.item.key])).toEqual([
      ['outgoing', 'blocks', key(3)],
    ]);
    expect(five.item.blocked).toBe(false);
  });

  it('shows the criteria, the sprint, the parent and the child count', async () => {
    const { item } = (await get(S.member, board(`/items/${key(2).toLowerCase()}`))).json<{
      item: {
        description: string;
        criteria: {
          done: number;
          total: number;
          items: { id: string; text: string; done: boolean }[];
        };
        sprint: { id: string; number: number; name: string; state: string };
        parent: { key: string };
      };
    }>();
    expect(item.description).toBe('Users sign in using a credential flow');
    expect(item.criteria).toMatchObject({ done: 1, total: 2 });
    expect(item.criteria.items.map((c) => [c.text, c.done])).toEqual([
      ['Shows an error', false],
      ['Remembers the user', true],
    ]);
    expect(item.criteria.items.every((c) => typeof c.id === 'string')).toBe(true);
    expect(item.sprint).toMatchObject({
      id: sprint1,
      number: 1,
      name: 'Planning',
      state: 'planned',
    });
    expect(item.parent.key).toBe(key(1));
    const epic = (await get(S.member, board(`/items/${key(1)}`))).json<{
      item: { childCount: number };
    }>();
    expect(epic.item.childCount).toBe(2);
  });

  it('lists recent comments oldest first; an archived one shows as removed with who and when', async () => {
    const one = await applied<{ commentId: string }>(S.member, 'RDA', 'comment.add', {
      itemId: ids[key(2)],
      body: 'first comment',
    });
    const two = await applied<{ commentId: string }>(S.owner, 'RDA', 'comment.add', {
      itemId: ids[key(2)],
      body: 'second comment',
    });
    await applied(S.owner, 'RDA', 'comment.archive', {
      commentId: two.commentId,
      expectedVersion: 1,
    });
    const { item } = (await get(S.viewer, board(`/items/${key(2)}`))).json<{
      item: {
        commentCount: number;
        comments: {
          id: string;
          body: string | null;
          archived: boolean;
          archivedAt: string | null;
          archivedBy: { id: string } | null;
          author: { id: string; displayName: string };
        }[];
      };
    }>();
    expect(item.commentCount).toBe(2);
    expect(item.comments.map((c) => [c.id, c.body, c.archived])).toEqual([
      [one.commentId, 'first comment', false],
      [two.commentId, null, true],
    ]);
    expect(item.comments[1]?.archivedBy?.id).toBe(U.owner);
    expect(item.comments[1]?.archivedAt).not.toBeNull();
    expect(item.comments[1]?.author.id).toBe(U.owner);
    expect(JSON.stringify(item)).not.toContain('second comment');
  });

  it('answers 404 for an unknown key, a malformed key and a key of another board', async () => {
    for (const k of [key(999), 'OTH-1', 'oth-1', 'nonsense', '%00', 'RDA-0', 'RDA-01', 'RDA-1x']) {
      for (const suffix of ['', '/history']) {
        const res = await get(S.member, board(`/items/${k}${suffix}`));
        expect([k + suffix, res.statusCode]).toEqual([k + suffix, 404]);
        expect(errorOf(res).code).toBe('not_found');
        expect(res.body).not.toContain('secret other');
      }
    }
    // A malformed percent escape is refused by the framework as a plain 400, never a 500.
    const broken = await get(S.member, board('/items/%E0%A4%A'));
    expect(broken.statusCode).toBe(400);
    expect(errorOf(broken).code).toBe('validation_failed');
    // The same key on the other board's own route works for its member only.
    expect((await get(S.stranger, '/api/boards/OTH/items/OTH-1')).statusCode).toBe(200);
    expect((await get(S.member, '/api/boards/OTH/items/OTH-1')).statusCode).toBe(404);
  });
});

describe('GET /items/:itemKey/history', () => {
  it('lists the item’s events newest first with before and after text for edits', async () => {
    const itemId = ids[key(2)] as string;
    await applied(S.member, 'RDA', 'item.update', {
      itemId,
      expectedVersion: await versionOf(key(2)),
      changes: { description: 'Second description text', title: 'Login with a password' },
    });
    await applied(S.owner, 'RDA', 'item.update', {
      itemId,
      expectedVersion: await versionOf(key(2)),
      changes: { description: 'Third description text' },
    });
    const comment = (await get(S.member, board(`/items/${key(2)}`))).json<{
      item: { comments: { id: string }[] };
    }>().item.comments[0] as { id: string };
    await applied(S.member, 'RDA', 'comment.edit', {
      commentId: comment.id,
      expectedVersion: 1,
      body: 'edited comment text',
    });
    const res = await get(S.viewer, board(`/items/${key(2)}/history`));
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      items: {
        id: number;
        type: string;
        occurredAt: string;
        actor: { type: string; id: string; displayName: string };
        undone: boolean;
        undoable: boolean;
        changes: { field: string; before: unknown; after: unknown }[];
      }[];
      nextCursor: string | null;
    }>();
    expect(body.nextCursor).toBeNull();
    const ids_ = body.items.map((e) => e.id);
    expect(ids_).toEqual([...ids_].sort((a, b) => b - a));
    expect(body.items.map((e) => e.type)).toEqual([
      'comment.edited',
      'item.updated',
      'item.updated',
      'comment.archived',
      'comment.added',
      'comment.added',
      'item.linked',
      'item.sprintSet',
      'item.created',
    ]);
    const [edited, thirdEdit, secondEdit] = body.items;
    expect(edited?.changes).toEqual([
      { field: 'body', before: 'first comment', after: 'edited comment text' },
    ]);
    expect(edited?.actor).toMatchObject({
      type: 'user',
      id: U.member,
      displayName: 'Display member17',
    });
    expect(thirdEdit?.changes).toEqual([
      { field: 'description', before: 'Second description text', after: 'Third description text' },
    ]);
    expect(secondEdit?.changes).toEqual([
      {
        field: 'description',
        before: 'Users sign in using a credential flow',
        after: 'Second description text',
      },
      { field: 'title', before: 'Login with password', after: 'Login with a password' },
    ]);
    expect(thirdEdit?.actor.id).toBe(U.owner);
    expect(
      body.items.every((e) => typeof e.occurredAt === 'string' && e.undoable !== undefined),
    ).toBe(true);
    expect(body.items.every((e) => !e.undone)).toBe(true);
  });

  it('pages 50 per page, newest first, with a cursor tied to the item', async () => {
    const itemId = ids[key(6)] as string;
    for (let n = 0; n < 55; n += 1) {
      await applied(S.member, 'RDA', 'comment.add', { itemId, body: `note ${n}` });
    }
    const first = (await get(S.member, board(`/items/${key(6)}/history`))).json<{
      items: { id: number }[];
      nextCursor: string | null;
    }>();
    expect(first.items).toHaveLength(50);
    expect(first.nextCursor).not.toBeNull();
    const second = (
      await get(S.member, board(`/items/${key(6)}/history?cursor=${first.nextCursor}`))
    ).json<{ items: { id: number }[]; nextCursor: string | null }>();
    expect(second.items).toHaveLength(6); // 55 comments + item.created
    expect(second.nextCursor).toBeNull();
    const all = [...first.items, ...second.items].map((e) => e.id);
    expect(all).toEqual([...all].sort((a, b) => b - a));
    expect(new Set(all).size).toBe(56);
    const { rows } = await db.owner.query<{ n: string }>(
      'select count(*) as n from events where item_id = $1',
      [itemId],
    );
    expect(Number(rows[0]?.n)).toBe(56);
    // The cursor belongs to this item: another item or the feed refuses it.
    for (const url of [
      board(`/items/${key(7)}/history?cursor=${first.nextCursor}`),
      board(`/events?cursor=${first.nextCursor}`),
    ]) {
      expect((await get(S.member, url)).statusCode).toBe(422);
    }
    expect((await get(S.member, board(`/items/${key(6)}/history?limit=101`))).statusCode).toBe(422);
    expect(
      (await get(S.member, board(`/items/${key(6)}/history?limit=7`))).json<{ items: unknown[] }>()
        .items,
    ).toHaveLength(7);
  });

  it('shows Anson’s trigger and reason, and marks an undone event', async () => {
    const runId = randomUUID();
    const made = await executeCommand(
      'item.update',
      {
        itemId: ids[key(8)],
        expectedVersion: await versionOf(key(8)),
        changes: { title: 'Filler 8 by Anson' },
      },
      {
        actor: await withRun(
          db,
          {
            type: 'anson',
            runId,
            trigger: { type: 'request', ref: 'msg-9' },
            reason: 'Tidying the title',
          },
          'RDA',
        ),
        boardKey: 'RDA',
        clock: systemClock,
        requestId: 'req-reads',
        pool: db.app,
      },
      commandRegistry,
    );
    expect(made.ok).toBe(true);
    const history = (await get(S.member, board(`/items/${key(8)}/history`))).json<{
      items: {
        id: number;
        actor: { type: string; id: string };
        reason: string;
        trigger: { type: string; ref: string };
        runId: string;
        undone: boolean;
        undoable: boolean;
      }[];
    }>();
    const event = history.items[0];
    expect(event).toMatchObject({
      actor: { type: 'anson', id: ANSON_ID },
      reason: 'Tidying the title',
      trigger: { type: 'request', ref: 'msg-9' },
      runId,
      undone: false,
      undoable: true,
    });
    await applied(S.member, 'RDA', 'undo.event', { eventId: event?.id });
    const after = (await get(S.member, board(`/items/${key(8)}/history`))).json<{
      items: { id: number; type: string; undone: boolean; undoOf: number | null }[];
    }>();
    expect(after.items[1]).toMatchObject({ id: event?.id, undone: true });
    expect(after.items[0]).toMatchObject({ undoOf: event?.id, undone: false });
  });
});

describe('GET /sprints and /sprints/:id', () => {
  it('lists sprints newest first with their item counts and points', async () => {
    const res = await get(S.viewer, board('/sprints'));
    expect(res.statusCode).toBe(200);
    const body = res.json<{
      items: {
        id: string;
        number: number;
        name: string;
        state: string;
        startDate: string;
        endDate: string;
        itemCount: number;
        points: number;
        committedPoints: number | null;
      }[];
      nextCursor: string | null;
    }>();
    expect(body.nextCursor).toBeNull();
    expect(
      body.items.map((s) => [s.id, s.name, s.state, s.startDate, s.itemCount, s.points]),
    ).toEqual([
      [sprint2, 'Sprint 2', 'planned', '2027-03-15', 0, 0],
      [sprint1, 'Planning', 'planned', '2027-03-01', 3, 4],
    ]);
    const filtered = await get(S.viewer, board('/sprints?state=active,completed'));
    expect(filtered.json<{ items: unknown[] }>().items).toEqual([]);
    const paged = (await get(S.viewer, board('/sprints?limit=1'))).json<typeof body>();
    expect(paged.items.map((s) => s.id)).toEqual([sprint2]);
    const next = (await get(S.viewer, board(`/sprints?limit=1&cursor=${paged.nextCursor}`))).json<
      typeof body
    >();
    expect(next.items.map((s) => s.id)).toEqual([sprint1]);
    expect(next.nextCursor).toBeNull();
    expect((await get(S.viewer, board('/sprints?state=bogus'))).statusCode).toBe(422);
  });

  it('shows a planned sprint with the commitments starting would make, and the capacity', async () => {
    await applied(S.member, 'RDA', 'sprint.setCapacity', {
      sprintId: sprint1,
      userId: U.member,
      daysOff: 1,
      focusFactor: 0.5,
    });
    const res = await get(S.viewer, board(`/sprints/${sprint1}`));
    expect(res.statusCode).toBe(200);
    const { sprint } = res.json<{
      sprint: {
        id: string;
        state: string;
        goal: string;
        items: { key: string; committed: boolean; completed: boolean }[];
        commitments: {
          projected: boolean;
          itemCount: number;
          points: number;
          items: { key: string }[];
        };
        totals: {
          itemCount: number;
          points: number;
          unestimated: number;
          completed: { itemCount: number; source: string };
        };
        capacity: {
          workingDays: number;
          members: {
            userId: string;
            role: string;
            daysOff: number;
            focusFactor: number;
            availableDays: number;
            capacityDays: number;
          }[];
          team: { availableDays: number; capacityDays: number };
        };
      };
    }>();
    expect(sprint).toMatchObject({ id: sprint1, state: 'planned' });
    expect(sprint.items.map((i) => [i.key, i.committed, i.completed])).toEqual([
      [key(2), true, false],
      [key(3), true, false],
      [key(4), true, false],
    ]);
    expect(sprint.commitments).toMatchObject({ projected: true, itemCount: 3, points: 4 });
    expect(sprint.totals).toMatchObject({ itemCount: 3, points: 4, unestimated: 1 });
    // 10 working days. Member: 1 day off, focus 0.5 -> 9 available, 4.5 capacity. Owner: defaults
    // (0 off, 0.8) -> 10 and 8. The viewer is not part of the team.
    expect(sprint.capacity.workingDays).toBe(10);
    const byUser = Object.fromEntries(sprint.capacity.members.map((m) => [m.userId, m]));
    expect(Object.keys(byUser).sort()).toEqual([U.member, U.owner].sort());
    expect(byUser[U.member]).toMatchObject({
      role: 'member',
      daysOff: 1,
      focusFactor: 0.5,
      availableDays: 9,
      capacityDays: 4.5,
    });
    expect(byUser[U.owner]).toMatchObject({
      daysOff: 0,
      focusFactor: 0.8,
      availableDays: 10,
      capacityDays: 8,
    });
    expect(sprint.capacity.team).toEqual({ availableDays: 19, capacityDays: 12.5 });
  });

  it('shows a started sprint: stored commitments, committed flags and completed by the shared rules', async () => {
    // RDA-9 is already Done when the sprint starts, so it is not committed (Pre-done rule). RDA-3
    // moves to Done after the start: committed and completed. RDA-10 joins after the start and is
    // finished: completed but not committed (scope added).
    await applied(S.member, 'RDA', 'item.setSprint', {
      itemId: ids[key(9)],
      expectedVersion: await versionOf(key(9)),
      sprintId: sprint1,
    });
    await applied(S.member, 'RDA', 'item.move', {
      itemId: ids[key(9)],
      expectedVersion: await versionOf(key(9)),
      columnId: colId('done'),
    });
    const sprintVersion = (await get(S.member, board(`/sprints/${sprint1}`))).json<{
      sprint: { version: number };
    }>().sprint.version;
    await applied(S.member, 'RDA', 'sprint.start', {
      sprintId: sprint1,
      expectedVersion: sprintVersion,
    });
    await applied(S.member, 'RDA', 'item.move', {
      itemId: ids[key(3)],
      expectedVersion: await versionOf(key(3)),
      columnId: colId('done'),
    });
    await applied(S.member, 'RDA', 'item.setSprint', {
      itemId: ids[key(10)],
      expectedVersion: await versionOf(key(10)),
      sprintId: sprint1,
    });
    await applied(S.member, 'RDA', 'item.move', {
      itemId: ids[key(10)],
      expectedVersion: await versionOf(key(10)),
      columnId: colId('done'),
    });
    await applied(S.member, 'RDA', 'item.update', {
      itemId: ids[key(3)],
      expectedVersion: await versionOf(key(3)),
      changes: { points: 5 },
    });
    const { sprint } = (await get(S.viewer, board(`/sprints/${sprint1}`))).json<{
      sprint: {
        state: string;
        startedAt: string;
        committedPoints: number;
        committedItemCount: number;
        items: { key: string; committed: boolean; completed: boolean; statusGroup: string }[];
        commitments: {
          projected: boolean;
          itemCount: number;
          points: number;
          items: { key: string; points: number | null }[];
        };
        totals: { completed: { itemCount: number; points: number; source: string } };
      };
    }>();
    expect(sprint.state).toBe('active');
    expect(sprint.committedItemCount).toBe(3);
    expect(sprint.commitments).toMatchObject({ projected: false, itemCount: 3 });
    // Points are those of the start (RDA-3 had none then), not today's.
    expect(sprint.commitments.items.map((c) => [c.key, c.points])).toEqual([
      [key(2), 3],
      [key(3), null],
      [key(4), 1],
    ]);
    const flags = Object.fromEntries(sprint.items.map((i) => [i.key, [i.committed, i.completed]]));
    expect(flags).toEqual({
      [key(2)]: [true, false],
      [key(3)]: [true, true],
      [key(4)]: [true, false],
      [key(9)]: [false, false], // done before the start: outside the sprint's accounting
      [key(10)]: [false, true], // finished after the start: scope added and completed
    });
    expect(sprint.totals.completed).toEqual({ itemCount: 2, points: 5, source: 'live' });
    // The list shows the same sprint as active.
    const listed = (await get(S.viewer, board('/sprints?state=active'))).json<{
      items: { id: string; state: string }[];
    }>();
    expect(listed.items.map((s) => [s.id, s.state])).toEqual([[sprint1, 'active']]);
    expect(await keys('sprint=active&limit=200')).toEqual([
      key(2),
      key(3),
      key(4),
      key(9),
      key(10),
    ]);
  });

  it('answers 404 for a malformed, unknown, archived or foreign sprint id', async () => {
    const foreign = (
      await db.owner.query<{ id: string }>(
        'select id::text as id from sprints where board_id = $1 limit 1',
        [otherBoardId],
      )
    ).rows[0]?.id;
    expect(foreign).toBeUndefined(); // OTH has none: make one
    const made = await applied<{ sprintId: string }>(S.stranger, 'OTH', 'sprint.create', {
      startDate: '2027-04-05',
      endDate: '2027-04-16',
    });
    for (const id of [randomUUID(), 'nonsense', '%00', made.sprintId, ' ']) {
      const res = await get(S.member, board(`/sprints/${id}`));
      expect([id, res.statusCode]).toEqual([id, 404]);
      expect(errorOf(res).code).toBe('not_found');
      expect(res.body).not.toContain('secret other');
    }
    expect((await get(S.stranger, `/api/boards/OTH/sprints/${made.sprintId}`)).statusCode).toBe(
      200,
    );
  });
});

describe('GET /events', () => {
  interface Feed {
    items: {
      id: number;
      type: string;
      itemKey: string | null;
      actor: { type: string; id: string | null };
      changedFields: string[];
      undone: boolean;
      changes?: unknown;
    }[];
    nextCursor: string | null;
  }
  const feed = async (qs = '', s: Session = S.viewer): Promise<Feed> => {
    const res = await get(s, `${board('/events')}${qs === '' ? '' : `?${qs}`}`);
    if (res.statusCode !== 200) throw new Error(`events?${qs}: ${res.statusCode} ${res.body}`);
    return res.json<Feed>();
  };

  it('pages the board’s events newest first, naming the fields that changed', async () => {
    const all = await feed('limit=200');
    const ids_ = all.items.map((e) => e.id);
    expect(ids_).toEqual([...ids_].sort((a, b) => b - a));
    expect(all.items.find((e) => e.type === 'board.created')).toBeDefined();
    const updated = all.items.find((e) => e.type === 'item.updated');
    expect(updated?.changedFields.length).toBeGreaterThan(0);
    // The feed does not carry values: only the history does.
    expect(updated).not.toHaveProperty('changes');
    expect(JSON.stringify(all)).not.toContain('Third description text');
    // Walk it in pages of 40.
    const seen: number[] = [];
    let cursor: string | null = null;
    do {
      const page: Feed = await feed(`limit=40${cursor === null ? '' : `&cursor=${cursor}`}`);
      seen.push(...page.items.map((e) => e.id));
      cursor = page.nextCursor;
    } while (cursor !== null);
    const { rows } = await db.owner.query<{ n: string }>(
      'select count(*) as n from events where board_id = $1',
      [boardId],
    );
    expect(seen).toHaveLength(Number(rows[0]?.n));
    expect(seen).toEqual(ids_.length === seen.length ? ids_ : seen);
    expect(new Set(seen).size).toBe(seen.length);
  });

  it('filters by after, actor (type or id), item key and type', async () => {
    const all = (await feed('limit=200')).items;
    const mid = all[10]?.id as number;
    const afterMid = (await feed(`after=${mid}&limit=200`)).items;
    expect(afterMid.every((e) => e.id > mid)).toBe(true);
    expect(afterMid).toHaveLength(all.filter((e) => e.id > mid).length);
    // Nothing is newer than the newest.
    expect((await feed(`after=${all[0]?.id}`)).items).toEqual([]);

    const byOwner = (await feed(`actor=${U.owner}&limit=200`)).items;
    expect(byOwner.length).toBeGreaterThan(0);
    expect(byOwner.every((e) => e.actor.id === U.owner)).toBe(true);
    expect(byOwner).toHaveLength(all.filter((e) => e.actor.id === U.owner).length);
    const users = (await feed('actor=user&limit=200')).items;
    expect(users.every((e) => e.actor.type === 'user')).toBe(true);
    const ansonEvents = (await feed('actor=anson&limit=200')).items;
    expect(ansonEvents.length).toBeGreaterThan(0);
    expect(ansonEvents.every((e) => e.actor.type === 'anson')).toBe(true);
    expect((await feed('actor=system')).items.every((e) => e.actor.type === 'system')).toBe(true);

    const byItem = (await feed(`itemKey=${key(3).toLowerCase()}&limit=200`)).items;
    expect(byItem.length).toBeGreaterThan(2);
    expect(byItem.every((e) => e.itemKey === key(3))).toBe(true);
    const types = (await feed('type=item.created,sprint.created&limit=200')).items;
    expect(new Set(types.map((e) => e.type))).toEqual(new Set(['item.created', 'sprint.created']));
    expect(types.filter((e) => e.type === 'item.created')).toHaveLength(17);
    expect(
      (await feed(`type=item.updated&itemKey=${key(3)}&actor=${U.member}`)).items.every(
        (e) => e.type === 'item.updated' && e.itemKey === key(3),
      ),
    ).toBe(true);
    // A later undo marks the original as undone.
    const undone = (await feed('type=item.updated&itemKey=RDA-8')).items;
    expect(undone.map((e) => e.undone)).toEqual([false, true]); // the undo, then the original
  });

  it('refuses bad filters with 422 and a foreign or unknown item key with 404', async () => {
    for (const qs of [
      'after=-1',
      'after=abc',
      'after=1e3',
      'actor=bob',
      'itemKey=nonsense',
      'type=a%20b',
      'type=' + 'x,'.repeat(11) + 'y',
      'limit=0',
      'cursor=zzz',
      'junk=1',
    ]) {
      const res = await get(S.viewer, `${board('/events')}?${qs}`);
      expect([qs, res.statusCode]).toEqual([qs, 422]);
    }
    for (const k of ['OTH-1', 'RDA-999']) {
      const res = await get(S.viewer, `${board('/events')}?itemKey=${k}`);
      expect([k, res.statusCode]).toEqual([k, 404]);
    }
    expect(
      (await get(S.viewer, board(`/events?actor=${randomUUID()}`))).json<Feed>().items,
    ).toEqual([]);
  });

  it('is backed by indexes for the actor filters (migration 0004)', async () => {
    const { rows } = await db.owner.query<{ indexname: string }>(
      "select indexname from pg_indexes where tablename = 'events' order by 1",
    );
    expect(rows.map((r) => r.indexname)).toEqual(
      expect.arrayContaining(['events_board_actor_idx', 'events_board_actor_type_idx']),
    );
  });
});

describe('access', () => {
  const routes = [
    '/items',
    `/items/${key(2)}`,
    `/items/${key(2)}/history`,
    '/sprints',
    '/sprints/SPRINT',
    '/events',
    '/events?actor=anson&type=item.created&after=1&limit=5',
    '/items?q=passw&type=story&limit=2',
  ];
  const urlFor = (boardKey: string, route: string): string =>
    `/api/boards/${boardKey}${route.replace('SPRINT', sprint1)}`;

  it('answers a non-member exactly as it answers an unknown board, on every read route', async () => {
    for (const route of routes) {
      for (const who of [S.stranger]) {
        const hidden = comparable(await get(who, urlFor('RDA', route)));
        const missing = comparable(await get(who, urlFor('NOSUCH', route)));
        expect([route, hidden.status]).toEqual([route, 404]);
        expect([route, hidden]).toEqual([route, missing]);
      }
    }
  });

  it('answers 401 without a session and never writes', async () => {
    const before = await boardDigest(db);
    for (const route of routes) {
      const res = await get(undefined, urlFor('RDA', route));
      expect([route, res.statusCode]).toEqual([route, 401]);
    }
    for (const route of routes) {
      for (const who of [S.owner, S.member, S.viewer, S.stranger])
        await get(who, urlFor('RDA', route));
    }
    expect(await boardDigest(db)).toEqual(before);
  });

  it('lets a Viewer read everything the reads offer', async () => {
    for (const route of routes) {
      const res = await get(S.viewer, urlFor('RDA', route));
      expect([route, res.statusCode]).toEqual([route, 200]);
    }
  });
});
