import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
// P3-29: the wizard's project interview (design 7.4, 8.2; REQ-DRAFT-05, REQ-ACC-09) against a real
// PostgreSQL, the real Fastify app and the fake model server: the 8-question cap, proposals only
// even on an Autopilot board with every action set to auto, working agreements saved as memory
// through `memory.remember` approval, and the step offered only when a planner model is connected.
import { createChatService } from '../../src/server/anson/chat';
import {
  INTERVIEW_ENOUGH_TEXT,
  MAX_INTERVIEW_QUESTIONS,
  countQuestions,
} from '../../src/server/anson/tasks/interview';
import { createWizardService } from '../../src/server/anson/wizard';
import { createCalibration } from '../../src/server/providers/estimate';
import { systemClock } from '../../src/shared/clock';
import { call, errorOf, makeApi, signIn } from '../support/api-harness';
import type { ApiHarness, Session } from '../support/api-harness';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import { textReply, toolCallReply } from '../support/fake-llm';
import type { FakeLlm, FakeLlmReply, FakeLlmScript } from '../support/fake-llm';
import { connectTiers } from '../support/model-tiers';
import { addUsers, createFixture, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';
import { createRuntimeHarness } from '../support/provider-runtime';

const U = userIds('29');
const harness = createRuntimeHarness();
const apis: ApiHarness[] = [];
const WHY = 'Part of the project interview';

let db: TestDb;
let f: ProposalFixture;
let owner: Session;
let member: Session;
let stranger: Session;
let admin: Session;

beforeAll(async () => {
  db = await createTestDb({ max: 12 });
  await addUsers(db, U, 'iv');
  f = createFixture(db, U, 'IV');
  owner = await signIn(db, U.owner);
  member = await signIn(db, U.member);
  stranger = await signIn(db, U.stranger);
  admin = await signIn(db, U.admin);
}, 120_000);

afterAll(async () => {
  await db.drop();
});

afterEach(async () => {
  for (const api of apis.splice(0)) await api.app.close();
  await harness.cleanup();
});

const planner = (...replies: FakeLlmReply[]): FakeLlmScript => ({
  name: 'planner',
  match: { model: 'planner-model' },
  reply: replies,
});

interface World {
  api: ApiHarness;
  server: FakeLlm;
}

async function world(scripts: FakeLlmScript[], connect = true): Promise<World> {
  const setup = await harness.setup({ scripts });
  await db.owner.query('delete from model_tiers');
  if (connect) {
    await connectTiers(db, setup.fx, setup.server.baseUrl, {
      contextWindow: 16_384,
      maxOutputTokens: 1_024,
    });
  }
  const shared = {
    pool: db.app,
    clock: systemClock,
    client: setup.runtime.client,
    calibration: createCalibration(),
  };
  const api = makeApi(db, {
    chat: createChatService(shared),
    wizard: createWizardService(shared),
  });
  await api.app.ready();
  apis.push(api);
  return { api, server: setup.server };
}

/** An Autopilot board whose whole matrix is `auto` and whose warm-up is over: the loosest there is. */
async function autopilotBoard(): Promise<Board> {
  const board = await f.teamBoard('autopilot');
  await ansonMayDoAnything(db, board.id);
  return board;
}

const base = (b: Board): string => `/api/boards/${b.key}/anson/wizard`;

async function startInterview(w: World, b: Board, who: Session = owner): Promise<string> {
  const res = await call(w.api.app, who, 'POST', `${base(b)}/conversation`, {});
  expect([200, 201]).toContain(res.statusCode);
  return res.json<{ conversation: { id: string } }>().conversation.id;
}

interface Sent {
  status: number;
  events: { type: string; [key: string]: unknown }[];
}

async function say(w: World, b: Board, id: string, text: string, who: Session = owner) {
  const res = await call(w.api.app, who, 'POST', `${base(b)}/conversations/${id}/messages`, {
    text,
  });
  const events: Sent['events'] = [];
  for (const block of res.payload.split('\n\n')) {
    const line = block.split('\n').find((l) => l.startsWith('data: '));
    if (line !== undefined) events.push(JSON.parse(line.slice(6)) as Sent['events'][number]);
  }
  return { status: res.statusCode, events } satisfies Sent;
}

const itemsOf = async (b: Board) =>
  (await db.owner.query<{ title: string }>('select title from items where board_id = $1', [b.id]))
    .rows;

const proposalsOf = async (b: Board) =>
  (
    await db.owner.query<{
      id: string;
      command_name: string;
      status: string;
      input: Record<string, unknown>;
    }>(
      'select id, command_name, status, input from proposals where board_id = $1 order by created_at, id',
      [b.id],
    )
  ).rows;

const memoryOf = async (b: Board) =>
  (
    await db.owner.query<{ kind: string; text: string }>(
      'select kind, text from anson_memory where board_id = $1',
      [b.id],
    )
  ).rows;

const plannerRequests = (w: World) => w.server.requests.filter((r) => r.model === 'planner-model');

const assistantTexts = async (id: string): Promise<string[]> =>
  (
    await db.owner.query<{ content: { type: string; text?: string }[] }>(
      `select content from anson_messages where conversation_id = $1 and role = 'assistant' order by seq`,
      [id],
    )
  ).rows.map((r) =>
    r.content
      .filter((p) => p.type === 'text')
      .map((p) => p.text ?? '')
      .join('\n'),
  );

const EPIC = { type: 'epic', title: 'Team onboarding', reason: WHY };
const STORY = {
  type: 'story',
  title: 'Invite a teammate by email',
  description: 'As an owner I invite a teammate so that they can join.',
  criteria: ['An invite email is sent'],
  points: 3,
  reason: WHY,
};
const AGREEMENT = {
  kind: 'working_agreement',
  text: 'A story is done when it is reviewed and deployed to staging.',
  reason: WHY,
};

describe('the interview proposes everything, even on Autopilot (REQ-DRAFT-05#2, P3-23 carry-over)', () => {
  it('turns create_item and remember into proposals on an Autopilot board with every action auto', async () => {
    const w = await world([
      planner(
        toolCallReply('create_item', EPIC),
        toolCallReply('create_item', STORY),
        toolCallReply('remember', AGREEMENT),
        textReply('I proposed one epic, one story and one working agreement. Please review them.'),
      ),
    ]);
    const b = await autopilotBoard();
    // The setup the test depends on: nothing on this board asks, so a chat run would apply.
    const levels = await db.owner.query<{ level: string }>(
      `select distinct level from autonomy_settings where board_id = $1 and action_type <> 'remember'`,
      [b.id],
    );
    expect(levels.rows).toEqual([{ level: 'auto' }]);
    const id = await startInterview(w, b);
    const sent = await say(w, b, id, 'We build a scrum board for small teams. Go ahead and draft.');
    expect(sent.events.at(-1)).toMatchObject({ type: 'done', status: 'succeeded' });
    expect(sent.events.filter((e) => e.type === 'proposal')).toHaveLength(3);
    expect(await itemsOf(b)).toEqual([]);
    expect(await memoryOf(b)).toEqual([]);
    const proposals = await proposalsOf(b);
    expect(proposals.map((p) => [p.command_name, p.status])).toEqual([
      ['item.create', 'pending'],
      ['item.create', 'pending'],
      ['memory.remember', 'pending'],
    ]);
    // Only these two tools are offered to the model.
    expect([...(plannerRequests(w)[0]?.toolNames ?? [])].sort()).toEqual([
      'create_item',
      'remember',
    ]);
  });

  it('still applies a chat run directly on the same Autopilot board', async () => {
    const w = await world([
      planner(toolCallReply('create_item', { ...STORY, type: 'story' }), textReply('Created it.')),
    ]);
    const b = await autopilotBoard();
    const created = await call(
      w.api.app,
      member,
      'POST',
      `/api/boards/${b.key}/anson/conversations`,
      {},
    );
    const cid = created.json<{ conversation: { id: string } }>().conversation.id;
    const res = await call(
      w.api.app,
      member,
      'POST',
      `/api/boards/${b.key}/anson/conversations/${cid}/messages`,
      { text: 'Write a user story: invite a teammate by email, with one criterion' },
    );
    expect(res.payload).toContain('"status":"succeeded"');
    expect(await itemsOf(b)).toEqual([{ title: STORY.title }]);
    expect(await proposalsOf(b)).toEqual([]);
  });

  it('cannot be switched on or off by a client: no request field reaches the run', async () => {
    const w = await world([planner(textReply('Hello.'))]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    // A message body is strict: an unknown field is refused, so `forceProposal` cannot be sent.
    for (const extra of [
      { forceProposal: true },
      { task: 'chat' },
      { actor: { forceProposal: true } },
    ]) {
      const res = await call(w.api.app, owner, 'POST', `${base(b)}/conversations/${id}/messages`, {
        text: 'hi',
        ...extra,
      });
      expect(res.statusCode).toBe(422);
    }
    // The commands endpoint is a person's: its envelope is strict as well, and a person's own
    // command is applied (a proposal is only ever Anson's).
    const url = `/api/boards/${b.key}/commands/item.create`;
    const flagged = await call(w.api.app, owner, 'POST', url, {
      input: { type: 'task', title: 'By a person' },
      forceProposal: true,
    });
    expect(flagged.statusCode).toBe(422);
    const flaggedInput = await call(w.api.app, owner, 'POST', url, {
      input: { type: 'task', title: 'By a person', forceProposal: true },
    });
    expect(flaggedInput.statusCode).toBe(422);
    expect(await itemsOf(b)).toEqual([]);
    const plain = await call(w.api.app, owner, 'POST', url, {
      input: { type: 'task', title: 'By a person' },
    });
    expect(plain.statusCode).toBe(200);
    expect(await itemsOf(b)).toEqual([{ title: 'By a person' }]);
    expect(await proposalsOf(b)).toEqual([]);
    expect(plannerRequests(w)).toHaveLength(0);
  });

  it('keeps a chat thread and a wizard thread apart', async () => {
    const w = await world([planner(textReply('Hello.'))]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    // A message to the interview through the chat route would run the chat task: refused.
    const viaChat = await call(
      w.api.app,
      owner,
      'POST',
      `/api/boards/${b.key}/anson/conversations/${id}/messages`,
      { text: 'Create a story for me' },
    );
    expect(viaChat.statusCode).toBe(404);
    // The chat list does not show the interview, and a chat thread is not an interview.
    const list = await call(w.api.app, owner, 'GET', `/api/boards/${b.key}/anson/conversations`);
    expect(list.json<{ items: unknown[] }>().items).toEqual([]);
    const chatMade = await call(
      w.api.app,
      owner,
      'POST',
      `/api/boards/${b.key}/anson/conversations`,
      {},
    );
    const cid = chatMade.json<{ conversation: { id: string } }>().conversation.id;
    const viaWizard = await call(
      w.api.app,
      owner,
      'POST',
      `${base(b)}/conversations/${cid}/messages`,
      { text: 'hi' },
    );
    expect(viaWizard.statusCode).toBe(404);
    expect(plannerRequests(w)).toHaveLength(0);
  });
});

describe('the question cap is enforced in code (REQ-DRAFT-05#1)', () => {
  const ask = (n: number): string =>
    `${Array.from({ length: n }, (_, i) => `Question number ${i + 1}, what is it?`).join(' ')}`;

  it('stops a model that keeps asking at 8 questions over the whole interview', async () => {
    const w = await world([
      planner(
        textReply(ask(3)), // 3 asked
        textReply(ask(3)), // 6 asked
        textReply(ask(5)), // 2 left: sent back once ...
        textReply(ask(5)), // ... and still too many: cut to 2 (8 asked)
        textReply(ask(2)), // none left: sent back once ...
        textReply(ask(2)), // ... and cut to nothing: the fixed sentence
      ),
    ]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);

    for (const text of ['It is a board.', 'For small teams.']) {
      const sent = await say(w, b, id, text);
      expect(sent.events.at(-1)).toMatchObject({ status: 'succeeded' });
    }
    const third = await say(w, b, id, 'Mostly developers.');
    expect(third.events.at(-1)).toMatchObject({ status: 'succeeded' });
    // The reply that broke the cap was sent back with the rule, never stored; the retry was cut.
    expect(plannerRequests(w)).toHaveLength(4);
    expect(plannerRequests(w)[3]?.promptText).toContain('at most 2 more questions');
    const texts = await assistantTexts(id);
    expect(texts).toHaveLength(3);
    expect(texts.map(countQuestions)).toEqual([3, 3, 2]);

    let status = (await call(w.api.app, owner, 'GET', base(b))).json<{
      questions: { asked: number; left: number; max: number };
    }>();
    expect(status.questions).toEqual({ asked: 8, left: 0, max: MAX_INTERVIEW_QUESTIONS });

    const fourth = await say(w, b, id, 'Anything else?');
    expect(fourth.events.at(-1)).toMatchObject({ status: 'succeeded' });
    const last = (await assistantTexts(id)).at(-1);
    expect(last).toBe(INTERVIEW_ENOUGH_TEXT);
    expect(plannerRequests(w)[5]?.promptText).toContain('all 8 questions are used');
    status = (await call(w.api.app, owner, 'GET', base(b))).json();
    expect(status.questions.asked).toBe(8);
    expect(status.questions.left).toBe(0);
  });

  it('lets a model that has used its questions draft, and counts nothing for the proposals', async () => {
    const w = await world([
      planner(
        textReply(ask(8)),
        toolCallReply('create_item', EPIC),
        textReply('Proposed an epic for you to approve.'),
      ),
    ]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    await say(w, b, id, 'It is a board for teams.');
    const sent = await say(w, b, id, 'Draft now.');
    expect(sent.events.some((e) => e.type === 'proposal')).toBe(true);
    expect((await proposalsOf(b)).map((p) => p.command_name)).toEqual(['item.create']);
  });
});

describe('one live interview per person and board', () => {
  it('returns one interview for 30 starts at the same moment, 201 for the new one and 200 after', async () => {
    const w = await world([planner(textReply('x'))]);
    const b = await autopilotBoard();
    const url = `${base(b)}/conversation`;
    const results = await Promise.all(
      Array.from({ length: 30 }, () => call(w.api.app, owner, 'POST', url, {})),
    );
    expect(new Set(results.map((r) => r.statusCode))).toEqual(new Set([200, 201]));
    expect(results.filter((r) => r.statusCode === 201)).toHaveLength(1);
    const ids = new Set(
      results.map((r) => r.json<{ conversation: { id: string } }>().conversation.id),
    );
    expect(ids.size).toBe(1);
    const rows = await db.owner.query(
      `select 1 from anson_conversations where board_id = $1 and kind = 'wizard'`,
      [b.id],
    );
    expect(rows.rows).toHaveLength(1);
  });

  it('gives no fresh cap to a second interview after the first was archived', async () => {
    const w = await world([planner(textReply(Array.from({ length: 8 }, () => 'Why?').join(' ')))]);
    const b = await autopilotBoard();
    const first = await startInterview(w, b);
    await say(w, b, first, 'We build boards.');
    await db.owner.query('update anson_conversations set archived_at = now() where id = $1', [
      first,
    ]);
    const second = await startInterview(w, b);
    expect(second).not.toBe(first);
    const status = await call(w.api.app, owner, 'GET', base(b));
    expect(status.json()).toMatchObject({
      conversationId: second,
      questions: { asked: 8, left: 0 },
    });
  });
});

describe('cancel is kind-aware', () => {
  it('lets neither route cancel the other kind of run', async () => {
    const w = await world([planner(textReply('Hello.'))]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    const chatMade = await call(
      w.api.app,
      owner,
      'POST',
      `/api/boards/${b.key}/anson/conversations`,
      {},
    );
    const cid = chatMade.json<{ conversation: { id: string } }>().conversation.id;
    const mk = async (conversationId: string, task: string) =>
      (
        await db.owner.query<{ id: string }>(
          `insert into anson_runs (board_id, conversation_id, trigger_type, trigger_ref, task, tier)
           values ($1, $2, 'request', 'x', $3, 'planner') returning id`,
          [b.id, conversationId, task],
        )
      ).rows[0]?.id;
    const wizardRun = await mk(id, 'interview');
    const chatRun = await mk(cid, 'chat');
    const chatCancel = (run: string | undefined) =>
      call(w.api.app, owner, 'POST', `/api/boards/${b.key}/anson/runs/${run}/cancel`, {});
    const wizardCancel = (run: string | undefined) =>
      call(w.api.app, owner, 'POST', `${base(b)}/runs/${run}/cancel`, {});
    expect((await chatCancel(wizardRun)).statusCode).toBe(404);
    expect((await wizardCancel(chatRun)).statusCode).toBe(404);
    const status = await db.owner.query<{ status: string }>(
      'select status from anson_runs where id = any($1)',
      [[wizardRun, chatRun]],
    );
    expect(status.rows.map((r) => r.status)).toEqual(['running', 'running']);
    expect((await wizardCancel(wizardRun)).statusCode).toBe(200);
    expect((await chatCancel(chatRun)).statusCode).toBe(200);
  });
});

describe('what the interview proposes', () => {
  it('refuses a parentKey and cuts a non-final reply that goes over the cap', async () => {
    const asks = (n: number): string => Array.from({ length: n }, () => 'Why?').join(' ');
    const w = await world([
      planner(
        textReply(asks(7)),
        toolCallReply('create_item', EPIC, { text: asks(3) }),
        toolCallReply('create_item', { ...STORY, parentKey: 'IV1-1' }),
        textReply('Done.'),
      ),
    ]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    await say(w, b, id, 'First.');
    const sent = await say(w, b, id, 'Second.');
    expect(sent.events.at(-1)).toMatchObject({ status: 'succeeded' });
    const texts = await assistantTexts(id);
    // 7 asked, 1 left: the tool-call reply kept one question, and was not re-asked.
    expect(texts.map(countQuestions).reduce((a, n) => a + n, 0)).toBe(8);
    expect(plannerRequests(w)).toHaveLength(4);
    // The story with a parentKey was refused as not allowed: only the epic became a proposal.
    expect((await proposalsOf(b)).map((p) => p.input.title)).toEqual(['Team onboarding']);
  });
});

describe('accepted working agreements become board memory (REQ-DRAFT-05#3)', () => {
  it('saves the agreement through memory.remember when its proposal is accepted', async () => {
    const w = await world([
      planner(toolCallReply('remember', AGREEMENT), textReply('One working agreement proposed.')),
    ]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    await say(w, b, id, 'Our definition of done: reviewed and on staging. Go ahead.');
    const [proposal] = await proposalsOf(b);
    expect(proposal).toMatchObject({ command_name: 'memory.remember', status: 'pending' });
    expect(await memoryOf(b)).toEqual([]);

    const accepted = await call(
      w.api.app,
      owner,
      'POST',
      `/api/boards/${b.key}/proposals/accept-batch`,
      {
        input: { proposalIds: [proposal?.id] },
      },
    );
    expect(accepted.statusCode).toBe(200);
    expect(await memoryOf(b)).toEqual([{ kind: 'working_agreement', text: AGREEMENT.text }]);
    expect((await proposalsOf(b))[0]?.status).toBe('accepted');
  });
});

describe('the step needs a planner model (REQ-ACC-09#3)', () => {
  it('reports it unavailable and answers a message with the connect-a-model notice, no model call', async () => {
    const w = await world([planner(textReply('never sent'))], false);
    const b = await autopilotBoard();
    const status = await call(w.api.app, owner, 'GET', base(b));
    expect(status.json()).toMatchObject({ available: false, paused: false });
    const id = await startInterview(w, b);
    const sent = await say(w, b, id, 'Hello');
    expect(sent.events.find((e) => e.type === 'notice')).toMatchObject({
      link: '/settings/models',
    });
    expect(sent.events.at(-1)).toMatchObject({ type: 'done', status: 'failed', local: true });
    expect(plannerRequests(w)).toHaveLength(0);
  });

  it('reports it available when a model is connected', async () => {
    const w = await world([planner(textReply('x'))]);
    const b = await autopilotBoard();
    const status = await call(w.api.app, owner, 'GET', base(b));
    expect(status.json()).toMatchObject({
      available: true,
      conversationId: null,
      questions: { asked: 0, left: 8, max: 8 },
    });
  });
});

describe('access', () => {
  it('lets only a board Owner in, behind a session and the CSRF token', async () => {
    const w = await world([planner(textReply('x'))]);
    const b = await autopilotBoard();
    const get = (s: Session | undefined) => call(w.api.app, s, 'GET', base(b));
    expect((await get(undefined)).statusCode).toBe(401);
    expect((await get(stranger)).statusCode).toBe(404);
    const denied = await get(member);
    expect(denied.statusCode).toBe(403);
    expect(errorOf(denied).code).toBe('forbidden');
    expect((await get(owner)).statusCode).toBe(200);
    // An instance Admin acts as Owner.
    expect((await get(admin)).statusCode).toBe(200);
    const noToken = await call(
      w.api.app,
      owner,
      'POST',
      `${base(b)}/conversation`,
      {},
      { csrf: false },
    );
    expect(noToken.statusCode).toBe(403);
    expect((await call(w.api.app, member, 'POST', `${base(b)}/conversation`, {})).statusCode).toBe(
      403,
    );
  });

  it('keeps an interview private to its person and returns the same one on a second start', async () => {
    const w = await world([planner(textReply('x'))]);
    const b = await autopilotBoard();
    const id = await startInterview(w, b);
    expect(await startInterview(w, b)).toBe(id);
    const read = (s: Session) => call(w.api.app, s, 'GET', `${base(b)}/conversations/${id}`);
    expect((await read(owner)).statusCode).toBe(200);
    // An Admin who is not the person sees nothing of it, as with a chat thread.
    expect((await read(admin)).statusCode).toBe(404);
    expect((await read(stranger)).statusCode).toBe(404);
    const other = await call(w.api.app, admin, 'POST', `${base(b)}/conversations/${id}/messages`, {
      text: 'hi',
    });
    expect(other.statusCode).toBe(404);
  });
});

describe('migration 0008 on a database the earlier race touched', () => {
  it('keeps the oldest live interview, archives the rest and creates the index', async () => {
    const b = await autopilotBoard();
    await db.owner.query('drop index anson_conversations_wizard_live_key');
    const ids: string[] = [];
    for (const created of ['2026-01-01', '2026-01-02', '2026-01-03']) {
      const row = await db.owner.query<{ id: string }>(
        `insert into anson_conversations (board_id, user_id, kind, created_at)
         values ($1, $2, 'wizard', $3) returning id`,
        [b.id, U.owner, created],
      );
      ids.push(row.rows[0]?.id ?? '');
    }
    const sql = await readFile(
      join(process.cwd(), 'migrations', '0008_wizard_interview.sql'),
      'utf8',
    );
    await db.owner.query(sql);
    const rows = await db.owner.query<{ id: string; live: boolean }>(
      `select id, archived_at is null as live from anson_conversations
        where board_id = $1 and kind = 'wizard' order by created_at`,
      [b.id],
    );
    expect(rows.rows).toEqual([
      { id: ids[0], live: true },
      { id: ids[1], live: false },
      { id: ids[2], live: false },
    ]);
    const index = await db.owner.query(
      `select 1 from pg_indexes where indexname = 'anson_conversations_wizard_live_key'`,
    );
    expect(index.rows).toHaveLength(1);
  });
});
