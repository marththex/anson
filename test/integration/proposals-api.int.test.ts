import { randomUUID } from 'node:crypto';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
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
