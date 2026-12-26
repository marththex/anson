import { randomUUID } from 'node:crypto';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { encodeCursor, filterHash } from '../../src/server/domain/cursor';
import { call, errorOf, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';

/** The proposal routes over HTTP (design 5.2, 8.3): the list, the batches, and the single decisions. */

const U = userIds('1a');
let db: TestDb;
let api: ApiHarness;
let f: ProposalFixture;
let owner: Session;
let member: Session;
let viewer: Session;
let stranger: Session;
let admin: Session;

beforeAll(async () => {
  db = await createTestDb({ max: 10 });
  await addUsers(db, U, 'pa');
  f = createFixture(db, U, 'PA');
  api = makeApi(db);
  await api.app.ready();
  owner = await signIn(db, U.owner);
  member = await signIn(db, U.member);
  viewer = await signIn(db, U.viewer);
  stranger = await signIn(db, U.stranger);
  admin = await signIn(db, U.admin);
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown, csrf = true): Promise<Res> =>
  call(api.app, s, 'POST', url, body, { csrf });

interface Pending {
  t: Board;
  ids: string[];
  items: string[];
}

/** `n` pending title proposals on separate items of a new board. */
async function pending(n: number): Promise<Pending> {
  const t = await f.teamBoard();
  const ids: string[] = [];
  const items: string[] = [];
  for (let i = 0; i < n; i += 1) {
    const item = await f.newItem(t);
    items.push(item.itemId);
    ids.push(
      await f.propose(t, 'item.update', {
        itemId: item.itemId,
        expectedVersion: 1,
        changes: { title: `New ${i}` },
      }),
    );
  }
  return { t, ids, items };
}

const results = (res: Res) =>
  res.json<{ results: { proposalId: string; status: string; error?: { code: string } }[] }>()
    .results;

describe('GET /api/boards/:key/proposals', () => {
  it('lists the proposals oldest first for any member, with the item key and the conflict', async () => {
    const { t, ids, items } = await pending(2);
    // The first item moved on in its title since the proposal was made.
    const edited = await f.exec(
      'item.update',
      { itemId: items[0], expectedVersion: 1, changes: { title: 'By hand' } },
      f.user(U.owner),
      t.key,
    );
    expect(edited.ok).toBe(true);
    for (const who of [owner, member, viewer, admin]) {
      const res = await get(who, `/api/boards/${t.key}/proposals`);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      const body = res.json<{
        items: {
          id: string;
          status: string;
          itemKey: string;
          summary: string;
          preview: unknown[];
          conflict: { fields: { field: string; changedBy: { id: string } }[] } | null;
        }[];
      }>();
      expect(body.items.map((p) => p.id)).toEqual(ids);
      expect(body.items[0]?.itemKey).toMatch(/^PA\d+-1$/);
      expect(body.items[0]?.conflict?.fields).toMatchObject([
        { field: 'title', changedBy: { id: U.owner } },
      ]);
      expect(body.items[1]?.conflict).toBeNull();
    }
  });

  it('filters by status, limits, and refuses bad queries', async () => {
    const { t, ids } = await pending(3);
    expect(
      (
        await post(member, `/api/boards/${t.key}/commands/proposal.reject`, {
          input: { proposalId: ids[0] },
        })
      ).statusCode,
    ).toBe(200);
    const only = await get(member, `/api/boards/${t.key}/proposals?status=pending`);
    expect(only.json<{ items: { id: string }[] }>().items.map((p) => p.id)).toEqual([
      ids[1],
      ids[2],
    ]);
    const rejected = await get(member, `/api/boards/${t.key}/proposals?status=rejected&limit=1`);
    expect(rejected.json<{ items: { id: string; decision: unknown }[] }>().items).toMatchObject([
      { id: ids[0], decision: { rejectReason: null } },
    ]);
    const one = await get(member, `/api/boards/${t.key}/proposals?limit=1`);
    expect(one.json<{ items: unknown[] }>().items).toHaveLength(1);
    for (const q of ['status=done', 'limit=0', 'limit=1000', 'x=1']) {
      expect((await get(member, `/api/boards/${t.key}/proposals?${q}`)).statusCode).toBe(422);
    }
  });

  it('is a 401 without a session and a 404 for a stranger or an unknown board', async () => {
    const { t } = await pending(1);
    expect((await get(undefined, `/api/boards/${t.key}/proposals`)).statusCode).toBe(401);
    expect((await get(stranger, `/api/boards/${t.key}/proposals`)).statusCode).toBe(404);
    expect((await get(member, '/api/boards/NOPE/proposals')).statusCode).toBe(404);
  });
});

describe('POST /api/boards/:key/proposals/accept-batch and reject-batch', () => {
  it('accepts in creation order and answers one result per proposal', async () => {
    const { t, ids } = await pending(3);
    const res = await post(member, `/api/boards/${t.key}/proposals/accept-batch`, {
      input: { proposalIds: [ids[2], ids[0], ids[1]] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(results(res).map((r) => [r.proposalId, r.status])).toEqual(
      ids.map((id) => [id, 'accepted']),
    );
    const titles = await f.rows<{ title: string }>(
      'select title from items where board_id = $1 order by created_at, id',
      [t.id],
    );
    expect(titles.map((r) => r.title).sort()).toEqual(['New 0', 'New 1', 'New 2']);
  });

  it('reports a conflict and a failure for single proposals, and carries on', async () => {
    const { t, ids, items } = await pending(3);
    expect(
      (
        await f.exec(
          'item.update',
          { itemId: items[1], expectedVersion: 1, changes: { title: 'Mine' } },
          f.user(U.owner),
          t.key,
        )
      ).ok,
    ).toBe(true);
    const missing = randomUUID();
    const res = await post(member, `/api/boards/${t.key}/proposals/accept-batch`, {
      input: { proposalIds: [...ids, missing] },
    });
    expect(res.statusCode).toBe(200);
    expect(results(res).map((r) => [r.status, r.error?.code])).toEqual([
      ['accepted', undefined],
      ['conflict', 'version_conflict'],
      ['accepted', undefined],
      ['failure', 'not_found'],
    ]);
  });

  it('rejects a batch with one reason', async () => {
    const { t, ids } = await pending(2);
    const res = await post(member, `/api/boards/${t.key}/proposals/reject-batch`, {
      input: { proposalIds: ids, reason: 'Not this sprint' },
    });
    expect(results(res).map((r) => r.status)).toEqual(['rejected', 'rejected']);
    const list = await get(member, `/api/boards/${t.key}/proposals?status=rejected`);
    expect(
      list
        .json<{ items: { decision: { rejectReason: string } }[] }>()
        .items.map((p) => p.decision.rejectReason),
    ).toEqual(['Not this sprint', 'Not this sprint']);
  });

  it('refuses a viewer per proposal, a stranger with 404, no session with 401, no CSRF with 403', async () => {
    const { t, ids } = await pending(1);
    const url = `/api/boards/${t.key}/proposals/accept-batch`;
    const body = { input: { proposalIds: ids } };
    const asViewer = await post(viewer, url, body);
    expect(asViewer.statusCode).toBe(200);
    expect(results(asViewer)).toMatchObject([{ status: 'failure', error: { code: 'forbidden' } }]);
    expect((await post(stranger, url, body)).statusCode).toBe(404);
    expect((await post(undefined, url, body)).statusCode).toBe(401);
    expect((await post(member, url, body, false)).statusCode).toBe(403);
    expect((await f.proposal(ids[0] as string)).status).toBe('pending');
  });

  it('validates the body: ids, duplicates, size, reason length and unknown keys', async () => {
    const { t, ids } = await pending(1);
    const url = `/api/boards/${t.key}/proposals/reject-batch`;
    const bad: unknown[] = [
      {},
      { input: {} },
      { input: { proposalIds: [] } },
      { input: { proposalIds: ['nope'] } },
      { input: { proposalIds: [ids[0], ids[0]] } },
      { input: { proposalIds: Array.from({ length: 51 }, () => randomUUID()) } },
      { input: { proposalIds: ids, reason: 'x'.repeat(301) } },
      { input: { proposalIds: ids, extra: 1 } },
      { input: { proposalIds: ids }, other: 1 },
    ];
    for (const body of bad) {
      const res = await post(member, url, body);
      expect([JSON.stringify(body), res.statusCode]).toEqual([JSON.stringify(body), 422]);
      expect(errorOf(res).code).toBe('validation_failed');
    }
    expect((await f.proposal(ids[0] as string)).status).toBe('pending');
  });

  it('does nothing on an archived board', async () => {
    const { t, ids } = await pending(1);
    await db.owner.query('update boards set archived_at = now() where id = $1', [t.id]);
    const res = await post(member, `/api/boards/${t.key}/proposals/accept-batch`, {
      input: { proposalIds: ids },
    });
    expect(res.statusCode).toBe(200);
    expect(results(res)).toMatchObject([{ status: 'failure' }]);
    expect((await f.proposal(ids[0] as string)).status).toBe('pending');
  });
});

describe('single decisions over the generic command route', () => {
  it('accepts with fields and edits, and answers the result of the stored command', async () => {
    const { t, ids, items } = await pending(1);
    const res = await post(member, `/api/boards/${t.key}/commands/proposal.accept`, {
      input: { proposalId: ids[0], edits: { title: 'Edited by a person' } },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json<{ status: string }>().status).toBe('applied');
    const row = await f.proposal(ids[0] as string);
    expect(row).toMatchObject({ status: 'accepted', decided_by: U.member });
    expect(row.final_input).toMatchObject({ changes: { title: 'Edited by a person' } });
    expect(row.input).toMatchObject({ changes: { title: 'New 0' } });
    const [item] = await f.rows<{ title: string }>('select title from items where id = $1', [
      items[0],
    ]);
    expect(item?.title).toBe('Edited by a person');
  });

  it('answers a stale decision with 409 and a viewer with 403', async () => {
    const { t, ids } = await pending(1);
    const url = `/api/boards/${t.key}/commands/proposal.reject`;
    expect((await post(viewer, url, { input: { proposalId: ids[0] } })).statusCode).toBe(403);
    expect((await post(member, url, { input: { proposalId: ids[0] } })).statusCode).toBe(200);
    const again = await post(member, url, { input: { proposalId: ids[0] } });
    expect(again.statusCode).toBe(409);
    expect(errorOf(again).code).toBe('invalid_state');
  });
});

describe('GET proposals: keyset cursor (P3-34)', () => {
  const page = async (key: string, query: string) =>
    (await get(member, `/api/boards/${key}/proposals?${query}`)).json<{
      items: { id: string }[];
      nextCursor: string | null;
    }>();

  it('pages oldest first without a skip or a repeat, even when a proposal is decided mid-way', async () => {
    const { t, ids } = await pending(5);
    const first = await page(t.key, 'status=pending&limit=2');
    expect(first.items.map((p) => p.id)).toEqual(ids.slice(0, 2));
    expect(first.nextCursor).toEqual(expect.any(String));
    // The first page's proposals are decided and a newer one arrives while the person reads.
    expect(
      (
        await post(member, `/api/boards/${t.key}/proposals/reject-batch`, {
          input: { proposalIds: ids.slice(0, 2) },
        })
      ).statusCode,
    ).toBe(200);
    const extra = await f.newItem(t);
    const late = await f.propose(t, 'item.update', {
      itemId: extra.itemId,
      expectedVersion: 1,
      changes: { title: 'Late' },
    });
    const second = await page(t.key, `status=pending&limit=2&cursor=${first.nextCursor}`);
    expect(second.items.map((p) => p.id)).toEqual(ids.slice(2, 4));
    const third = await page(t.key, `status=pending&limit=2&cursor=${second.nextCursor}`);
    expect(third.items.map((p) => p.id)).toEqual([ids[4], late]);
    expect(third.nextCursor).toBeNull();
  });

  it('keeps the order of proposals made within the same millisecond', async () => {
    const { t, ids } = await pending(4);
    await db.owner.query(
      `update proposals set created_at = date_trunc('milliseconds', created_at) +
         (array_position($2::uuid[], id) * interval '1 microsecond') where board_id = $1`,
      [t.id, ids],
    );
    const seen: string[] = [];
    let cursor: string | null = null;
    do {
      const next = await page(t.key, `limit=1${cursor === null ? '' : `&cursor=${cursor}`}`);
      seen.push(...next.items.map((p) => p.id));
      cursor = next.nextCursor;
    } while (cursor !== null);
    expect(seen).toEqual(ids);
  });

  it('caps a page at 200, and refuses a cursor of another board, another filter or a forged one', async () => {
    const { t } = await pending(3);
    expect((await get(member, `/api/boards/${t.key}/proposals?limit=201`)).statusCode).toBe(422);
    expect((await get(member, `/api/boards/${t.key}/proposals?limit=200`)).statusCode).toBe(200);
    const first = await page(t.key, 'status=pending&limit=1');
    const other = await pending(1);
    for (const url of [
      `/api/boards/${other.t.key}/proposals?status=pending&cursor=${first.nextCursor}`,
      `/api/boards/${t.key}/proposals?status=rejected&cursor=${first.nextCursor}`,
      `/api/boards/${t.key}/proposals?status=pending&cursor=not-a-cursor`,
    ]) {
      const res = await get(member, url);
      expect([url, res.statusCode]).toEqual([url, 422]);
      expect(errorOf(res).code).toBe('validation_failed');
    }
    expect((await get(stranger, `/api/boards/${t.key}/proposals?limit=1`)).statusCode).toBe(404);
  });
});

describe('batch ids are case-insensitive (P3-34)', () => {
  it('accepts an upper-case id once, with no trailing not_found, and treats a repeat in two cases as a repeat', async () => {
    const { t, ids } = await pending(2);
    const res = await post(member, `/api/boards/${t.key}/proposals/accept-batch`, {
      input: { proposalIds: [(ids[0] as string).toUpperCase(), ids[1]] },
    });
    expect(res.statusCode).toBe(200);
    expect(results(res).map((r) => [r.proposalId, r.status])).toEqual(
      ids.map((id) => [id, 'accepted']),
    );
    const again = await post(member, `/api/boards/${t.key}/proposals/reject-batch`, {
      input: { proposalIds: [ids[0], (ids[0] as string).toUpperCase()] },
    });
    expect(again.statusCode).toBe(422);
  });

  it('rejects an upper-case id the same way', async () => {
    const { t, ids } = await pending(1);
    const res = await post(member, `/api/boards/${t.key}/proposals/reject-batch`, {
      input: { proposalIds: [(ids[0] as string).toUpperCase()] },
    });
    expect(results(res).map((r) => [r.proposalId, r.status])).toEqual([[ids[0], 'rejected']]);
  });
});

describe('GET proposals: stale and child count (P3-34)', () => {
  interface View {
    id: string;
    stale: boolean;
    childCount: number | null;
    status: string;
  }
  const view = async (key: string, id: string): Promise<View> => {
    const res = await get(member, `/api/boards/${key}/proposals?limit=200`);
    const found = res.json<{ items: View[] }>().items.find((p) => p.id === id);
    if (found === undefined) throw new Error('proposal not listed');
    return found;
  };

  it('marks a pending proposal whose item was archived as stale, and no other', async () => {
    const { t, ids, items } = await pending(2);
    expect(await view(t.key, ids[0] as string)).toMatchObject({ stale: false });
    const archived = await f.exec(
      'item.archive',
      { itemId: items[0], expectedVersion: 1 },
      f.user(U.owner),
      t.key,
    );
    expect(archived.ok).toBe(true);
    expect(await view(t.key, ids[0] as string)).toMatchObject({ stale: true, status: 'pending' });
    expect(await view(t.key, ids[1] as string)).toMatchObject({ stale: false });
    // Rejecting it is the way out.
    const rejected = await post(member, `/api/boards/${t.key}/commands/proposal.reject`, {
      input: { proposalId: ids[0] },
    });
    expect(rejected.statusCode).toBe(200);
    expect(await view(t.key, ids[0] as string)).toMatchObject({ stale: false, status: 'rejected' });
  });

  it('counts the active descendants an archive with archiveChildren would take along, as they are now', async () => {
    const t = await f.teamBoard();
    const epic = await f.newItem(t, 'epic');
    const child = await f.newItem(t, 'story', { parentId: epic.itemId });
    await f.newItem(t, 'task', { parentId: child.itemId });
    const id = await f.propose(t, 'item.archive', {
      itemId: epic.itemId,
      expectedVersion: 1,
      archiveChildren: true,
    });
    expect(await view(t.key, id)).toMatchObject({ childCount: 2, stale: false });
    // A child added since is counted: the number is the live one, not the one at proposal time.
    await f.newItem(t, 'story', { parentId: epic.itemId });
    expect(await view(t.key, id)).toMatchObject({ childCount: 3 });
    const plain = await f.propose(t, 'item.archive', { itemId: child.itemId, expectedVersion: 1 });
    expect(await view(t.key, plain)).toMatchObject({ childCount: null });
  });
});

describe('GET proposals: what can be accepted on its own (P3-34)', () => {
  it('names the change keys and their groups, and none for a command accepted whole', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const update = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'T', points: 3 },
    });
    const create = await f.propose(t, 'item.create', {
      type: 'story',
      title: 'Drafted',
      criteria: [{ text: 'It works' }],
    });
    const res = await get(member, `/api/boards/${t.key}/proposals?status=pending`);
    const byId = new Map(
      res
        .json<{
          items: {
            id: string;
            changeKeys: string[];
            keyGroups: { keys: string[]; required: boolean }[];
          }[];
        }>()
        .items.map((p) => [p.id, p]),
    );
    expect(byId.get(update)?.changeKeys.sort()).toEqual(['points', 'title']);
    expect(byId.get(create)?.changeKeys.sort()).toEqual(['criteria', 'title', 'type']);
    expect(byId.get(create)?.keyGroups).toEqual([{ keys: ['type', 'title'], required: true }]);
  });
});

describe('GET proposals: stale means archived after the proposal (P3-34 review)', () => {
  it('does not call an item.unarchive proposal on an archived item stale, and accepting it works', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const archived = await f.exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      f.user(U.owner),
      t.key,
    );
    expect(archived.ok).toBe(true);
    const id = await f.propose(t, 'item.unarchive', { itemId: item.itemId, expectedVersion: 2 });
    const list = await get(member, `/api/boards/${t.key}/proposals?status=pending`);
    expect(list.json<{ items: { id: string; stale: boolean }[] }>().items).toMatchObject([
      { id, stale: false },
    ]);
    const res = await post(member, `/api/boards/${t.key}/commands/proposal.accept`, {
      input: { proposalId: id },
    });
    expect(res.statusCode).toBe(200);
    const [row] = await f.rows<{ archived_at: Date | null }>(
      'select archived_at from items where id = $1',
      [item.itemId],
    );
    expect(row?.archived_at).toBeNull();
  });

  it('is stale only for an archive that came after the proposal was made', async () => {
    const t = await f.teamBoard();
    const item = await f.newItem(t);
    const id = await f.propose(t, 'item.update', {
      itemId: item.itemId,
      expectedVersion: 1,
      changes: { title: 'T' },
    });
    const stale = async () =>
      (await get(member, `/api/boards/${t.key}/proposals?status=pending`))
        .json<{ items: { id: string; stale: boolean }[] }>()
        .items.find((p) => p.id === id)?.stale;
    expect(await stale()).toBe(false);
    await f.exec(
      'item.archive',
      { itemId: item.itemId, expectedVersion: 1 },
      f.user(U.owner),
      t.key,
    );
    expect(await stale()).toBe(true);
  });
});

describe('GET proposals: forged cursors are a 422, never a 500 (P3-34 review)', () => {
  it('refuses timestamps that Postgres would not parse', async () => {
    const { t } = await pending(2);
    const id = randomUUID();
    const forged = [
      '9999999999',
      '2026-13-45 99:99:99+00',
      '1111111111111',
      '2026-02-30 10:00:00+00',
      '2026-01-01 10:00:60+00',
      '2026-01-01 10:00:00+99',
      '0000-01-01 10:00:00+00',
    ];
    for (const at of forged) {
      const cursor = encodeCursor(
        { kind: 'proposals', boardId: t.id, filter: filterHash({ status: undefined }) },
        { at, id },
      );
      const res = await get(member, `/api/boards/${t.key}/proposals?cursor=${cursor}`);
      expect([at, res.statusCode]).toEqual([at, 422]);
      expect(errorOf(res).code).toBe('validation_failed');
    }
  });

  it('accepts the real cursor the route made', async () => {
    const { t } = await pending(3);
    const first = (await get(member, `/api/boards/${t.key}/proposals?limit=1`)).json<{
      nextCursor: string;
    }>();
    const next = await get(
      member,
      `/api/boards/${t.key}/proposals?limit=1&cursor=${first.nextCursor}`,
    );
    expect(next.statusCode).toBe(200);
  });
});
