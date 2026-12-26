import { effectiveLevel } from '../../src/server/commands/autonomy';
import { loadAutonomyState } from '../../src/server/commands/autonomy-commands';
import { poolQueryable } from '../../src/server/commands/context';
import { AUTOPILOT_PRESET, SUPERVISED_PRESET } from '../../src/shared/autonomy';
import { addUser, call, errorOf, makeApi, newBoardInput, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { seedProposal } from '../support/proposals';

// P3-37: `GET /api/boards/:key/autonomy`, the Owner's read of the matrix, mode, custom flag,
// budgets, pause flag and drafting warm-up status that the Autonomy tab shows.

const U = {
  owner: '37100000-0000-4000-8000-000000000001',
  member: '37100000-0000-4000-8000-000000000002',
  stranger: '37100000-0000-4000-8000-000000000003',
};
let db: TestDb;
let api: ApiHarness;
const S = {} as Record<keyof typeof U, Session>;

const get = (s: Session | undefined, url = '/api/boards/AUT/autonomy'): Promise<Res> =>
  call(api.app, s, 'GET', url);
const command = (s: Session, name: string, input: unknown): Promise<Res> =>
  call(api.app, s, 'POST', '/api/boards/AUT/commands/' + name, { input });

interface Body {
  mode: string;
  custom: boolean;
  paused: boolean;
  matrix: Record<string, string>;
  budget: { runTokens: number; dayTokens: number };
  warmup: {
    done: boolean;
    applies: boolean;
    acceptedDrafts: number;
    medianEditRatio: number | null;
    needed: number;
    maxMedian: number;
  };
}

async function boardId(): Promise<string> {
  const { rows } = await db.owner.query<{ id: string }>("select id from boards where key = 'AUT'");
  return (rows[0] as { id: string }).id;
}

beforeAll(async () => {
  db = await createTestDb();
  for (const [name, id] of Object.entries(U)) await addUser(db, id, `${name}37`);
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);
  const made = await call(api.app, S.owner, 'POST', '/api/boards', { input: newBoardInput('AUT') });
  expect(made.statusCode).toBe(201);
  const added = await command(S.owner, 'member.add', { userId: U.member, role: 'member' });
  expect(added.statusCode).toBe(200);
}, 120_000);

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('GET /api/boards/:key/autonomy', () => {
  it('gives an Owner the preset matrix, the budgets and an empty warm-up', async () => {
    const res = await get(S.owner);
    expect(res.statusCode).toBe(200);
    const body = res.json<Body>();
    expect(body.mode).toBe('autopilot');
    expect(body.custom).toBe(false);
    expect(body.paused).toBe(false);
    expect(body.matrix).toEqual(AUTOPILOT_PRESET);
    expect(body.budget).toEqual({ runTokens: 100000, dayTokens: 2000000 });
    expect(body.warmup).toEqual({
      done: false,
      applies: true,
      acceptedDrafts: 0,
      medianEditRatio: null,
      needed: 20,
      maxMedian: 0.15,
    });
  });

  it('follows the commands: a cell edit makes it custom, a mode rewrites the matrix', async () => {
    const cell = await command(S.owner, 'autonomy.setLevel', {
      actionType: 'comment',
      level: 'ask',
    });
    expect(cell.statusCode).toBe(200);
    let body = (await get(S.owner)).json<Body>();
    expect(body.custom).toBe(true);
    expect(body.matrix.comment).toBe('ask');
    const mode = await command(S.owner, 'autonomy.setMode', { mode: 'supervised' });
    expect(mode.statusCode).toBe(200);
    body = (await get(S.owner)).json<Body>();
    expect(body).toMatchObject({ mode: 'supervised', custom: false });
    expect(body.matrix).toEqual(SUPERVISED_PRESET);
    const paused = await command(S.owner, 'anson.pause', {});
    expect(paused.statusCode).toBe(200);
    expect((await get(S.owner)).json<Body>().paused).toBe(true);
  });

  it('counts accepted story drafts and takes the median of the latest 20', async () => {
    const id = await boardId();
    for (let i = 0; i < 20; i += 1) {
      const pid = await seedProposal(db, {
        boardId: id,
        command: 'item.create',
        input: { title: 'aaaaaaaaaa' },
        actionTypes: ['draft_story'],
        decidingActionType: 'draft_story',
        status: 'accepted',
        createdAt: new Date(Date.UTC(2020, 0, 1, 0, i)),
      });
      // Ten drafts unchanged (ratio 0) and ten with 2 of the 12 characters of the joined text changed.
      const final = i < 10 ? 'aaaaaaaaaa' : 'aaaaaaaabb';
      await db.owner.query('update proposals set final_input = $2::jsonb where id = $1', [
        pid,
        JSON.stringify({ title: final }),
      ]);
    }
    const body = (await get(S.owner)).json<Body>();
    expect(body.warmup.acceptedDrafts).toBe(20);
    expect(body.warmup.medianEditRatio).toBeCloseTo(1 / 12, 10);
    expect(body.warmup.done).toBe(false);
  });

  it('shows a missing row as Ask first, exactly what the resolver enforces', async () => {
    const id = await boardId();
    await db.owner.query(
      "delete from autonomy_settings where board_id = $1 and action_type in ('comment', 'create_task')",
      [id],
    );
    const body = (await get(S.owner)).json<Body>();
    expect(body.matrix.comment).toBe('ask');
    expect(body.matrix.create_task).toBe('ask');
    const state = await loadAutonomyState(poolQueryable(db.app), id);
    for (const [type, level] of Object.entries(body.matrix)) {
      if (type === 'draft_story') continue; // warm-up is shown apart, in `warmup`
      expect(level).toBe(effectiveLevel(type as never, state.board, state.settings).level);
    }
  });

  it('reports that warm-up does not apply when draft_story is Never', async () => {
    const set = await command(S.owner, 'autonomy.setLevel', {
      actionType: 'draft_story',
      level: 'never',
    });
    expect(set.statusCode).toBe(200);
    const body = (await get(S.owner)).json<Body>();
    expect(body.matrix.draft_story).toBe('never');
    expect(body.warmup.applies).toBe(false);
  });

  it('does not count the accepted drafts of another board', async () => {
    const made = await call(api.app, S.owner, 'POST', '/api/boards', {
      input: newBoardInput('AU2'),
    });
    expect(made.statusCode).toBe(201);
    const other = await db.owner.query<{ id: string }>("select id from boards where key = 'AU2'");
    const pid = await seedProposal(db, {
      boardId: (other.rows[0] as { id: string }).id,
      command: 'item.create',
      input: { title: 'x' },
      actionTypes: ['draft_story'],
      decidingActionType: 'draft_story',
      status: 'accepted',
    });
    await db.owner.query('update proposals set final_input = input where id = $1', [pid]);
    const mine = (await get(S.owner)).json<Body>();
    expect(mine.warmup.acceptedDrafts).toBe(20);
    const theirs = (await get(S.owner, '/api/boards/AU2/autonomy')).json<Body>();
    expect(theirs.warmup.acceptedDrafts).toBe(1);
  });

  it('refuses a Member with 403, a stranger with 404 and a signed-out caller with 401', async () => {
    const member = await get(S.member);
    expect(member.statusCode).toBe(403);
    expect(errorOf(member).code).toBe('forbidden');
    expect((await get(S.stranger)).statusCode).toBe(404);
    expect((await get(undefined)).statusCode).toBe(401);
  });

  it('refuses a query parameter for an Owner', async () => {
    expect((await get(S.owner, '/api/boards/AUT/autonomy?x=1')).statusCode).toBe(422);
  });
});
