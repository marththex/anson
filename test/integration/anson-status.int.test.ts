import { randomUUID } from 'node:crypto';
import { addUser, call, errorOf, makeApi, newBoardInput, signIn } from '../support/api-harness';
import type { ApiHarness, Res, Session } from '../support/api-harness';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { ensureRun } from '../support/runs';

// P3-33: `GET /api/boards/:key/anson/status` and the pause commands the sidebar uses (REQ-AUTO-10#1,
// REQ-AUTO-12#3, REQ-UI-02#1). The day's use comes from model_calls (child runs must not double
// count) and "today" is the board's time zone day.

const U = {
  owner: '33100000-0000-4000-8000-000000000001',
  member: '33100000-0000-4000-8000-000000000002',
  viewer: '33100000-0000-4000-8000-000000000003',
  stranger: '33100000-0000-4000-8000-000000000004',
};
let db: TestDb;
let api: ApiHarness;
let providerId: string;
const S = {} as Record<keyof typeof U, Session>;

const get = (s: Session | undefined, url: string): Promise<Res> => call(api.app, s, 'GET', url);
const command = (s: Session, name: string, input: unknown): Promise<Res> =>
  call(api.app, s, 'POST', `/api/boards/STA/commands/${name}`, { input });

interface StatusBody {
  mode: string;
  paused: boolean;
  canPause: boolean;
  budget: { dayTokens: number; usedTokens: number; percent: number };
}
const status = async (s: Session): Promise<StatusBody> => {
  const res = await get(s, '/api/boards/STA/anson/status');
  expect(res.statusCode).toBe(200);
  return res.json<StatusBody>();
};

async function boardId(): Promise<string> {
  const { rows } = await db.owner.query<{ id: string }>("select id from boards where key = 'STA'");
  return (rows[0] as { id: string }).id;
}

async function spend(tokensIn: number, tokensOut: number, at: Date): Promise<void> {
  const id = await boardId();
  const runId = randomUUID();
  await ensureRun(db, id, runId, { status: 'succeeded' });
  await db.owner.query(
    `insert into model_calls (board_id, run_id, tier, provider_id, model, tokens_in, tokens_out,
                              status, occurred_at)
     values ($1, $2, 'planner', $3, 'm', $4, $5, 'ok', $6)`,
    [id, runId, providerId, tokensIn, tokensOut, at],
  );
}

beforeAll(async () => {
  db = await createTestDb();
  for (const [name, id] of Object.entries(U)) await addUser(db, id, `${name}33`);
  api = makeApi(db);
  await api.app.ready();
  for (const name of Object.keys(U) as (keyof typeof U)[]) S[name] = await signIn(db, U[name]);
  const made = await call(api.app, S.owner, 'POST', '/api/boards', { input: newBoardInput('STA') });
  expect(made.statusCode).toBe(201);
  for (const [user, role] of [
    [U.member, 'member'],
    [U.viewer, 'viewer'],
  ] as const) {
    const added = await command(S.owner, 'member.add', { userId: user, role });
    expect(added.statusCode).toBe(200);
  }
  const p = await db.owner.query<{ id: string }>(
    `insert into model_providers (name, kind, api_format, base_url, path, timeout_ms, max_retries,
                                  stream_format)
     values ('status test', 'llm', 'chat_completions', 'http://127.0.0.1:1', '/chat/completions',
             1000, 0, 'auto') returning id`,
  );
  providerId = (p.rows[0] as { id: string }).id;
}, 120_000);

afterAll(async () => {
  await api.app.close();
  await db.drop();
});

describe('GET /api/boards/:key/anson/status', () => {
  it('answers every member, a Viewer included, and 404s a stranger', async () => {
    for (const [s, canPause] of [
      [S.owner, true],
      [S.member, true],
      [S.viewer, false],
    ] as const) {
      const body = await status(s);
      expect(body.paused).toBe(false);
      expect(body.canPause).toBe(canPause);
      expect(['autopilot', 'supervised']).toContain(body.mode);
    }
    const res = await get(S.stranger, '/api/boards/STA/anson/status');
    expect(res.statusCode).toBe(404);
    expect(errorOf(res).code).toBe('not_found');
    expect((await get(undefined, '/api/boards/STA/anson/status')).statusCode).toBe(401);
  });

  it("reports the share of today's budget from model_calls, not from anson_runs", async () => {
    const set = await command(S.owner, 'budget.set', { runTokens: 5000, dayTokens: 10_000 });
    expect(set.statusCode).toBe(200);
    expect((await status(S.member)).budget).toEqual({
      dayTokens: 10_000,
      usedTokens: 0,
      percent: 0,
    });
    await spend(3000, 1200, new Date());
    // A run row that holds the same tokens (a parent of child runs) must not count again.
    const id = await boardId();
    await ensureRun(db, id, randomUUID(), { status: 'succeeded', tokensIn: 9000, tokensOut: 9000 });
    expect((await status(S.viewer)).budget).toEqual({
      dayTokens: 10_000,
      usedTokens: 4200,
      percent: 42,
    });
  });

  it('ignores calls of earlier days and caps the percent at 100', async () => {
    await spend(500_000, 0, new Date(Date.now() - 3 * 24 * 3_600_000));
    expect((await status(S.member)).budget.usedTokens).toBe(4200);
    await spend(50_000, 0, new Date());
    expect((await status(S.member)).budget).toMatchObject({ usedTokens: 54_200, percent: 100 });
  });

  it('follows the mode and the pause flag; any Member pauses and resumes, a Viewer cannot', async () => {
    const mode = await command(S.owner, 'autonomy.setMode', { mode: 'autopilot' });
    expect(mode.statusCode).toBe(200);
    expect((await status(S.member)).mode).toBe('autopilot');

    expect((await command(S.viewer, 'anson.pause', {})).statusCode).toBe(403);
    expect((await status(S.viewer)).paused).toBe(false);
    expect((await command(S.member, 'anson.pause', {})).statusCode).toBe(200);
    expect((await status(S.viewer)).paused).toBe(true);
    expect((await command(S.member, 'anson.resume', {})).statusCode).toBe(200);
    expect((await status(S.viewer)).paused).toBe(false);
  });
});
