import { OPEN_INVITE_LIMIT } from '../../src/server/auth/invites';
import { listOpenBoardInvites } from '../../src/server/auth/board-invites';
import { poolQueryable } from '../../src/server/commands/context';
import { createTestDb } from '../support/db';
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

// P2-28: the open-invite lists (board and instance), so an Owner can revoke an earlier link.

const U = {
  admin: '28000000-0000-4000-8000-000000000001',
  owner: '28000000-0000-4000-8000-000000000002',
  owner2: '28000000-0000-4000-8000-000000000003',
  member: '28000000-0000-4000-8000-000000000004',
  viewer: '28000000-0000-4000-8000-000000000005',
  stranger: '28000000-0000-4000-8000-000000000006',
};

let db: TestDb;
let api: ApiHarness;
const S = {} as Record<keyof typeof U, Session>;

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const post = (s: Session | undefined, url: string, body?: unknown): Promise<Res> =>
  call(api.app, s, 'POST', url, body);

interface InviteItem {
  id: string;
  boardRole?: string;
  role?: string;
  createdBy: { id: string; displayName: string };
  createdAt: string;
  expiresAt: string;
}
interface ListBody {
  items: InviteItem[];
  nextCursor: string | null;
}

/** Creates a board invite and returns its id and the raw token from the link. */
async function boardInvite(
  s: Session,
  key: string,
  role = 'member',
): Promise<{ id: string; token: string }> {
  const res = await post(s, `/api/boards/${key}/invites`, { role });
  if (res.statusCode !== 201) throw new Error(`invite: ${res.statusCode} ${res.body}`);
  const body = res.json<{ invite: { id: string }; link: string }>();
  return { id: body.invite.id, token: body.link.split('/invite/')[1] ?? '' };
}

async function instanceInvite(s: Session, role = 'user'): Promise<{ id: string; token: string }> {
  const res = await post(s, '/api/admin/invites', { role });
  if (res.statusCode !== 201) throw new Error(`invite: ${res.statusCode} ${res.body}`);
  const body = res.json<{ invite: { id: string }; link: string }>();
  return { id: body.invite.id, token: body.link.split('/invite/')[1] ?? '' };
}

const ids = (res: Res): string[] => res.json<ListBody>().items.map((i) => i.id);

beforeAll(async () => {
  db = await createTestDb();
  await addUser(db, U.admin, 'admin28', 'admin');
  for (const [name, id] of Object.entries(U)) {
    if (name !== 'admin') await addUser(db, id, `${name}28`);
  }
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);
  const created = await post(S.owner, '/api/boards', {
    input: newBoardInput('INV28', 'Invite List Board'),
  });
  if (created.statusCode !== 201 && created.statusCode !== 200)
    throw new Error(`board: ${created.body}`);
  const addMember = async (userId: string, role: string): Promise<void> => {
    const res = await post(S.owner, '/api/boards/INV28/commands/member.add', {
      input: { userId, role },
    });
    if (res.statusCode !== 200) throw new Error(`member.add: ${res.body}`);
  };
  await addMember(U.owner2, 'owner');
  await addMember(U.member, 'member');
  await addMember(U.viewer, 'viewer');
});

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('GET /api/boards/:key/invites', () => {
  it('lists open invites only: revoked, used and expired ones are left out', async () => {
    const open = await boardInvite(S.owner, 'INV28', 'viewer');
    const revoked = await boardInvite(S.owner, 'INV28');
    const used = await boardInvite(S.owner, 'INV28');
    const expired = await boardInvite(S.owner, 'INV28');
    expect((await post(S.owner, `/api/boards/INV28/invites/${revoked.id}/revoke`)).statusCode).toBe(
      200,
    );
    await db.owner.query('update invites set used_at = now(), used_by = $2 where id = $1', [
      used.id,
      U.stranger,
    ]);
    await db.owner.query(
      "update invites set expires_at = now() - interval '1 minute' where id = $1",
      [expired.id],
    );

    const res = await get(S.owner, '/api/boards/INV28/invites');
    expect(res.statusCode).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    const body = res.json<ListBody>();
    expect(body.nextCursor).toBeNull();
    expect(ids(res)).toContain(open.id);
    for (const gone of [revoked.id, used.id, expired.id]) expect(ids(res)).not.toContain(gone);
    const item = body.items.find((i) => i.id === open.id);
    expect(item).toMatchObject({
      id: open.id,
      boardRole: 'viewer',
      createdBy: { id: U.owner, displayName: 'Display owner28' },
    });
    expect(item?.createdAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(item?.expiresAt).toMatch(/^\d{4}-\d\d-\d\dT/);
    expect(Object.keys(item ?? {}).sort()).toEqual(
      ['boardRole', 'createdAt', 'createdBy', 'expiresAt', 'id'].sort(),
    );
  });

  it('never puts a token or its hash in a response', async () => {
    const a = await boardInvite(S.owner, 'INV28');
    const hashes = await db.owner.query<{ hex: string }>(
      "select encode(token_hash, 'hex') as hex from invites",
    );
    const res = await get(S.owner, '/api/boards/INV28/invites');
    expect(res.body).not.toContain(a.token);
    for (const { hex } of hashes.rows) {
      expect(res.body).not.toContain(hex);
      expect(res.body).not.toContain(Buffer.from(hex, 'hex').toString('base64'));
      expect(res.body).not.toContain(Buffer.from(hex, 'hex').toString('base64url'));
    }
    expect(res.body.toLowerCase()).not.toMatch(/token|hash|\/invite\//);
    const admin = await get(S.admin, '/api/admin/invites');
    expect(admin.body.toLowerCase()).not.toMatch(/token|hash|\/invite\//);
  });

  it('is gated by role: Owner and Admin read it, Member and Viewer get 403, others 404', async () => {
    const mine = await boardInvite(S.owner, 'INV28');
    expect(ids(await get(S.owner, '/api/boards/INV28/invites'))).toContain(mine.id);
    // Every open invite of the board is visible to another Owner and to the Admin.
    expect(ids(await get(S.owner2, '/api/boards/INV28/invites'))).toContain(mine.id);
    expect(ids(await get(S.admin, '/api/boards/INV28/invites'))).toContain(mine.id);
    for (const who of [S.member, S.viewer]) {
      const res = await get(who, '/api/boards/INV28/invites');
      expect(res.statusCode).toBe(403);
      expect(res.body).not.toContain(mine.id);
      expect(errorOf(res).code).toBe('forbidden');
    }
    expect((await get(undefined, '/api/boards/INV28/invites')).statusCode).toBe(401);
  });

  it('answers a non-member exactly as it answers an unknown board', async () => {
    const seen = await get(S.stranger, '/api/boards/INV28/invites');
    const missing = await get(S.stranger, '/api/boards/NOSUCH/invites');
    expect(seen.statusCode).toBe(404);
    expect(comparable(seen)).toEqual(comparable(missing));
  });

  it('does not list invites of another board, and leaves the board data alone', async () => {
    const other = await post(S.owner2, '/api/boards', {
      input: newBoardInput('INV29', 'Other Invite Board'),
    });
    expect([200, 201]).toContain(other.statusCode);
    const elsewhere = await boardInvite(S.owner2, 'INV29');
    const before = await boardDigest(db);
    const res = await get(S.owner, '/api/boards/INV28/invites');
    expect(ids(res)).not.toContain(elsewhere.id);
    expect(ids(await get(S.owner2, '/api/boards/INV29/invites'))).toEqual([elsewhere.id]);
    expect(await boardDigest(db)).toEqual(before);
  });

  it('drops an invite whose creator is no longer an Owner, as the link itself is dead', async () => {
    const bye = await boardInvite(S.owner2, 'INV28');
    expect(ids(await get(S.owner, '/api/boards/INV28/invites'))).toContain(bye.id);
    await db.owner.query(
      "update board_members set role = 'member' where user_id = $1 and board_id = (select id from boards where key = 'INV28')",
      [U.owner2],
    );
    expect(ids(await get(S.owner, '/api/boards/INV28/invites'))).not.toContain(bye.id);
    await db.owner.query(
      "update board_members set role = 'owner' where user_id = $1 and board_id = (select id from boards where key = 'INV28')",
      [U.owner2],
    );
  });

  it('drops an invite whose creator was deactivated', async () => {
    const gone = await boardInvite(S.owner2, 'INV28');
    expect(ids(await get(S.owner, '/api/boards/INV28/invites'))).toContain(gone.id);
    await db.owner.query('update users set is_active = false where id = $1', [U.owner2]);
    try {
      expect(ids(await get(S.owner, '/api/boards/INV28/invites'))).not.toContain(gone.id);
    } finally {
      await db.owner.query('update users set is_active = true where id = $1', [U.owner2]);
    }
  });

  it('leaves out an invite that expires exactly at the time of the request', async () => {
    const edge = await boardInvite(S.owner, 'INV28');
    const { rows } = await db.owner.query<{ id: string; expires_at: Date }>(
      'select b.id::text as id, i.expires_at from invites i join boards b on b.id = i.board_id where i.id = $1',
      [edge.id],
    );
    const boardId = rows[0]?.id ?? '';
    const expiresAt = rows[0]?.expires_at ?? new Date(0);
    const at = async (now: Date): Promise<string[]> =>
      (await listOpenBoardInvites(poolQueryable(db.app), boardId, now)).map((i) => i.id);
    expect(await at(new Date(expiresAt.getTime() - 1))).toContain(edge.id);
    expect(await at(expiresAt)).not.toContain(edge.id);
  });

  it('lists nothing for an archived board', async () => {
    const created = await post(S.owner, '/api/boards', {
      input: newBoardInput('INV30', 'Archived Invite Board'),
    });
    expect([200, 201]).toContain(created.statusCode);
    const kept = await boardInvite(S.owner, 'INV30');
    expect(ids(await get(S.owner, '/api/boards/INV30/invites'))).toEqual([kept.id]);
    const archived = await post(S.owner, '/api/boards/INV30/commands/board.archive', {
      input: { expectedVersion: 1 },
    });
    expect(archived.statusCode).toBe(200);
    const res = await get(S.owner, '/api/boards/INV30/invites');
    expect(res.statusCode).toBe(200);
    expect(res.json<ListBody>().items).toEqual([]);
  });

  it('lets a revoke show up at once, and a non-creator Owner is told why it fails', async () => {
    const mine = await boardInvite(S.owner, 'INV28');
    const denied = await post(S.owner2, `/api/boards/INV28/invites/${mine.id}/revoke`);
    expect(denied.statusCode).toBe(403);
    expect(errorOf(denied).message).toContain('Owner who created it');
    expect(ids(await get(S.owner2, '/api/boards/INV28/invites'))).toContain(mine.id);
    expect((await post(S.admin, `/api/boards/INV28/invites/${mine.id}/revoke`)).statusCode).toBe(
      200,
    );
    expect(ids(await get(S.owner2, '/api/boards/INV28/invites'))).not.toContain(mine.id);
  });
});

describe('GET /api/admin/invites', () => {
  it('is Admin only', async () => {
    for (const who of [S.owner, S.member, S.stranger]) {
      expect((await get(who, '/api/admin/invites')).statusCode).toBe(403);
    }
    expect((await get(undefined, '/api/admin/invites')).statusCode).toBe(401);
    expect((await get(S.admin, '/api/admin/invites')).statusCode).toBe(200);
  });

  it('lists open instance invites only, with role instead of boardRole, newest first', async () => {
    const first = await instanceInvite(S.admin, 'user');
    const second = await instanceInvite(S.admin, 'admin');
    const revoked = await instanceInvite(S.admin);
    const used = await instanceInvite(S.admin);
    const expired = await instanceInvite(S.admin);
    const board = await boardInvite(S.owner, 'INV28');
    expect((await post(S.admin, `/api/admin/invites/${revoked.id}/revoke`)).statusCode).toBe(200);
    await db.owner.query('update invites set used_at = now(), used_by = $2 where id = $1', [
      used.id,
      U.stranger,
    ]);
    await db.owner.query(
      "update invites set expires_at = now() - interval '1 minute' where id = $1",
      [expired.id],
    );

    const res = await get(S.admin, '/api/admin/invites');
    expect(res.headers['cache-control']).toBe('no-store');
    const listed = ids(res);
    expect(listed.indexOf(second.id)).toBeLessThan(listed.indexOf(first.id));
    for (const gone of [revoked.id, used.id, expired.id, board.id]) {
      expect(listed).not.toContain(gone);
    }
    const item = res.json<ListBody>().items.find((i) => i.id === second.id);
    expect(item).toMatchObject({
      id: second.id,
      role: 'admin',
      createdBy: { id: U.admin, displayName: 'Display admin28' },
    });
    expect(Object.keys(item ?? {}).sort()).toEqual(
      ['createdAt', 'createdBy', 'expiresAt', 'id', 'role'].sort(),
    );
    expect(Date.parse(item?.createdAt ?? '')).not.toBeNaN();
    expect(res.json<ListBody>().nextCursor).toBeNull();
    for (const t of [first.token, second.token, board.token]) expect(res.body).not.toContain(t);
    const hashes = await db.owner.query<{ hex: string }>(
      "select encode(token_hash, 'hex') as hex from invites",
    );
    for (const { hex } of hashes.rows) expect(res.body).not.toContain(hex);
  });

  it('shows a revoke at once', async () => {
    const one = await instanceInvite(S.admin);
    expect(ids(await get(S.admin, '/api/admin/invites'))).toContain(one.id);
    await post(S.admin, `/api/admin/invites/${one.id}/revoke`);
    expect(ids(await get(S.admin, '/api/admin/invites'))).not.toContain(one.id);
  });
});

describe('the open-invite list limit (P3-31, carry-over from P2-28)', () => {
  /** Seeds `count` open invites, the n-th created n seconds from now, so the newest is known. */
  async function seed(boardId: string | null, count: number): Promise<string[]> {
    const { rows } = await db.owner.query<{ id: string }>(
      `insert into invites (token_hash, created_by, instance_role, board_id, board_role, created_at,
                            expires_at)
       select decode(md5(random()::text || g::text) || md5(g::text || clock_timestamp()::text), 'hex'),
              $1, 'user', $2::uuid, case when $2::uuid is null then null else 'member' end,
              now() + g * interval '1 second', now() + interval '2 days'
         from generate_series(1, $3::int) g
       returning id`,
      [U.owner, boardId, count],
    );
    return rows.map((r) => r.id);
  }

  it('returns exactly OPEN_INVITE_LIMIT (200) board invites out of 201, newest first', async () => {
    const board = await db.owner.query<{ id: string }>('select id from boards where key = $1', [
      'INV28',
    ]);
    const boardId = board.rows[0]?.id ?? '';
    const seeded = await db.owner.query<{ id: string; created_at: Date }>(
      `select id, created_at from invites where board_id = $1 and used_at is null
         and revoked_at is null and expires_at > now()`,
      [boardId],
    );
    expect(seeded.rows.length).toBeLessThan(OPEN_INVITE_LIMIT);
    const added = await seed(boardId, OPEN_INVITE_LIMIT + 1);
    const res = await get(S.owner, '/api/boards/INV28/invites');
    expect(res.statusCode).toBe(200);
    const items = res.json<ListBody>().items;
    expect(OPEN_INVITE_LIMIT).toBe(200);
    expect(items).toHaveLength(OPEN_INVITE_LIMIT);
    const times = items.map((i) => Date.parse(i.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    // The 200 newest are all from the seeded batch (it is newer than every earlier invite).
    expect(new Set(ids(res)).size).toBe(OPEN_INVITE_LIMIT);
    for (const id of ids(res)) expect(added).toContain(id);
    const direct = await listOpenBoardInvites(poolQueryable(db.app), boardId, new Date());
    expect(direct).toHaveLength(OPEN_INVITE_LIMIT);
  });

  it('returns exactly OPEN_INVITE_LIMIT (200) instance invites out of 201, newest first', async () => {
    const added = await seed(null, OPEN_INVITE_LIMIT + 1);
    const res = await get(S.admin, '/api/admin/invites');
    expect(res.statusCode).toBe(200);
    const items = res.json<ListBody>().items;
    expect(items).toHaveLength(OPEN_INVITE_LIMIT);
    const times = items.map((i) => Date.parse(i.createdAt));
    expect([...times].sort((a, b) => b - a)).toEqual(times);
    for (const id of ids(res)) expect(added).toContain(id);
  });
});
