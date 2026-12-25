// P3-20: the agent loop (design 7.3) end to end against the fake model server and a real Postgres.
// Nothing here calls a real provider: the model is `test/support/fake-llm.ts`, the tools are test
// doubles registered through the same registry P3-22 and P3-23 use, and every write goes through
// the command pipeline with the run's own id.
import { Writable } from 'node:stream';
import Fastify from 'fastify';
import { z } from 'zod';
import { appendMessage } from '../../src/server/anson/runs-repo';
import { poolTierResolver, runTask, sharedCalibration } from '../../src/server/anson/run';
import { calibrationKey } from '../../src/server/anson/tiers';
import { createToolRegistry, fixedToolAccess } from '../../src/server/anson/tool-registry';
import type {
  RunDeps,
  RunEvent,
  RunResult,
  TaskSpec,
  ToolContext,
  ToolOutcome,
  ToolRegistry,
  ToolSpec,
} from '../../src/server/anson/run-types';
import { executeCommand } from '../../src/server/commands/pipeline';
import { commandRegistry } from '../../src/server/commands/registry';
import { isUserRequestMessage } from '../../src/server/commands/request-message';
import { WriteLimiter } from '../../src/server/commands/write-limits';
import type { Actor } from '../../src/server/commands/types';
import { createLoggerOptions } from '../../src/server/logging';
import { createCalibration } from '../../src/server/providers/estimate';
import type { ModelTier } from '../../src/server/providers/types';
import { createTestDb } from '../support/db';
import type { TestDb } from '../support/db';
import {
  contextOverflowReply,
  errorReply,
  jsonReply,
  textReply,
  toolCallReply,
} from '../support/fake-llm';
import type { FakeLlmOptions, FakeLlmReply, FakeLlmScript } from '../support/fake-llm';
import { ansonMayDoAnything } from '../support/anson-autonomy';
import { connectTiers } from '../support/model-tiers';
import type { ConnectOptions } from '../support/model-tiers';
import { createFixture, addUsers, userIds } from '../support/proposal-fixture';
import type { Board, ProposalFixture } from '../support/proposal-fixture';
import { createRuntimeHarness } from '../support/provider-runtime';
import type { RuntimeSetup } from '../support/provider-runtime';
import { ensureRun, newRunId } from '../support/runs';
import type { ModelRuntimeOptions } from '../../src/server/providers/model-client';
import type { Pool } from '../../src/server/db/pool';

const U = userIds('1e');
const harness = createRuntimeHarness();

let db: TestDb;
let f: ProposalFixture;

beforeAll(async () => {
  db = await createTestDb({ max: 8 });
  await addUsers(db, U, 'loop');
  f = createFixture(db, U, 'LP');
}, 120_000);

afterAll(async () => {
  await db.drop();
});

afterEach(async () => {
  await harness.cleanup();
});

// ---------------------------------------------------------------------------------------------
// Helpers.
// ---------------------------------------------------------------------------------------------

interface World extends RuntimeSetup {
  providerId: string;
}

interface WorldOptions {
  fake?: Omit<FakeLlmOptions, 'scripts'>;
  connect?: ConnectOptions;
  runtime?: Partial<ModelRuntimeOptions>;
}

/** A fake model server, a runtime on it, and the three tiers mapped to a provider row on it. */
async function world(scripts: FakeLlmScript[], options: WorldOptions = {}): Promise<World> {
  const setup = await harness.setup({ scripts, ...options.fake }, {}, options.runtime);
  const providerId = await connectTiers(db, setup.fx, setup.server.baseUrl, options.connect);
  return { ...setup, providerId };
}

interface BoardOptions {
  mode?: 'autopilot' | 'supervised';
  /** Every matrix row `auto` (default true). */
  free?: boolean;
  runTokens?: number;
  dayTokens?: number;
}

async function newBoard(options: BoardOptions = {}): Promise<Board> {
  const t = await f.teamBoard(options.mode ?? 'autopilot');
  if (options.free !== false) await ansonMayDoAnything(db, t.id);
  if (options.runTokens !== undefined || options.dayTokens !== undefined) {
    await db.owner.query(
      `update boards set budget_run_tokens = coalesce($2, budget_run_tokens),
                         budget_day_tokens = coalesce($3, budget_day_tokens) where id = $1`,
      [t.id, options.runTokens ?? null, options.dayTokens ?? null],
    );
  }
  return t;
}

interface Chat {
  conversationId: string;
  messageId: string;
}

async function addMessage(
  t: Board,
  conversationId: string,
  seq: number,
  role: 'user' | 'assistant' | 'tool' | 'notice',
  content: unknown,
): Promise<string> {
  const res = await db.owner.query<{ id: string }>(
    `insert into anson_messages (board_id, conversation_id, seq, role, source, content)
     values ($1, $2, $3, $4, 'text', $5::jsonb) returning id`,
    [t.id, conversationId, seq, role, JSON.stringify(content)],
  );
  return (res.rows[0] as { id: string }).id;
}

/** A personal thread of the member with one stored user message: what a chat run answers. */
async function chat(t: Board, text = 'Please look at the board', userId = U.member): Promise<Chat> {
  const c = await db.owner.query<{ id: string }>(
    `insert into anson_conversations (board_id, user_id, kind) values ($1, $2, 'chat') returning id`,
    [t.id, userId],
  );
  const conversationId = (c.rows[0] as { id: string }).id;
  const messageId = await addMessage(t, conversationId, 0, 'user', [{ type: 'text', text }]);
  return { conversationId, messageId };
}

function taskFor(t: Board, c: Chat, over: Partial<TaskSpec> = {}): TaskSpec {
  return {
    name: 'chat',
    boardKey: t.key,
    tier: 'planner',
    trigger: { type: 'request', ref: c.messageId },
    conversationId: c.conversationId,
    tools: ['read_note', 'add_comment'],
    ...over,
  };
}

/** What the tool doubles saw and what a test hooks into them. */
interface Probe {
  /** The arguments each handler call received, by tool name. */
  args: Record<string, unknown[]>;
  /** The run row as a handler saw it. */
  snapshots: { status: string; used: number; steps: number }[];
  abort?: AbortController;
  /** Runs inside the `hook` tool. */
  hook?: (ctx: ToolContext) => Promise<void>;
  inspected: Actor[];
  itemId?: string;
}

function newProbe(): Probe {
  return { args: {}, snapshots: [], inspected: [] };
}

function seen(probe: Probe, name: string, args: unknown): void {
  (probe.args[name] ??= []).push(args);
}

async function viaPipeline(
  name: string,
  input: unknown,
  ctx: ToolContext,
  call: { reason?: string; confirmsUserRequest?: string } = {},
): Promise<ToolOutcome> {
  const res = await executeCommand(
    name,
    input,
    ctx.commandContext({ reason: 'Because it was asked', ...call }),
    commandRegistry,
  );
  if (!res.ok) return { content: JSON.stringify({ error: res.error.code }), isError: true };
  if (res.value.status === 'proposed') {
    return { content: JSON.stringify({ status: 'proposed' }), proposalId: res.value.proposalId };
  }
  return { content: JSON.stringify({ status: 'applied' }), wrote: 1 };
}

async function snapshot(probe: Probe, ctx: ToolContext): Promise<void> {
  const res = await db.owner.query<{ status: string; used: number; steps: number }>(
    `select status, (tokens_in + tokens_out)::int as used, steps from anson_runs where id = $1`,
    [ctx.runId],
  );
  probe.snapshots.push(res.rows[0] as { status: string; used: number; steps: number });
}

const noteArgs = z.object({ topic: z.string() }).strict();
const commentArgs = z.object({ itemId: z.string(), body: z.string() }).strict();
const archiveArgs = z
  .object({ itemId: z.string(), expectedVersion: z.number().int(), quote: z.string().optional() })
  .strict();
const noArgs = z.object({}).strict();

function tool(
  name: string,
  schema: z.ZodType,
  handler: (args: unknown, ctx: ToolContext) => Promise<ToolOutcome>,
): ToolSpec {
  return { name, description: `The ${name} tool.`, schema, handler };
}

function tools(probe: Probe, extra: ToolSpec[] = []): ToolRegistry {
  return createToolRegistry([
    tool('read_note', noteArgs, async (args, ctx) => {
      seen(probe, 'read_note', args);
      await snapshot(probe, ctx);
      return { content: JSON.stringify({ note: `notes about ${noteArgs.parse(args).topic}` }) };
    }),
    tool('add_comment', commentArgs, async (args, ctx) => {
      seen(probe, 'add_comment', args);
      await snapshot(probe, ctx);
      const a = commentArgs.parse(args);
      return viaPipeline('comment.add', { itemId: a.itemId, body: a.body }, ctx);
    }),
    tool('archive_item', archiveArgs, async (args, ctx) => {
      seen(probe, 'archive_item', args);
      const a = archiveArgs.parse(args);
      return viaPipeline(
        'item.archive',
        { itemId: a.itemId, expectedVersion: a.expectedVersion },
        ctx,
        a.quote === undefined ? {} : { confirmsUserRequest: a.quote },
      );
    }),
    tool('inspect', noArgs, (_args, ctx) => {
      probe.inspected.push(ctx.commandContext().actor);
      return Promise.resolve({ content: '{"ok":true}' });
    }),
    tool('stop', noArgs, () => {
      probe.abort?.abort();
      return Promise.resolve({ content: '{"stopping":true}' });
    }),
    tool('hook', noArgs, async (_args, ctx) => {
      await probe.hook?.(ctx);
      return { content: '{"hooked":true}' };
    }),
    tool('boom', noArgs, () => Promise.reject(new Error('handler bug SECRET-HANDLER-TEXT'))),
    ...extra,
  ]);
}

function depsFor(w: World, registry: ToolRegistry, over: Partial<RunDeps> = {}): RunDeps {
  return {
    pool: db.app,
    client: w.runtime.client,
    clock: f.clock,
    tiers: poolTierResolver(db.app),
    calibration: createCalibration(),
    tools: registry,
    // These tests use made-up tools and task names: the caller gives the access (the default one
    // is limited to the table of design 7.4, see tools.int.test.ts).
    toolAccess: ({ task }) => fixedToolAccess(task.tools ?? []),
    anson: { writeLimiter: new WriteLimiter() },
    ...over,
  };
}

async function go(task: TaskSpec, deps: RunDeps): Promise<RunResult> {
  const outcome = await runTask(task, deps);
  if (!outcome.ok)
    throw new Error(`runTask failed: ${outcome.error.code} ${outcome.error.message}`);
  return outcome.value;
}

function events(): { list: RunEvent[]; emit: (e: RunEvent) => void } {
  const list: RunEvent[] = [];
  return { list, emit: (e) => list.push(e) };
}

interface RunRow {
  status: string;
  tier: string;
  tokens_in: number;
  tokens_out: number;
  tokens_cached: number;
  steps: number;
  writes: number;
  error_code: string | null;
  finished: boolean;
  conversation_id: string | null;
}

async function runRow(runId: string): Promise<RunRow> {
  const res = await db.owner.query<RunRow>(
    `select status, tier, tokens_in, tokens_out, tokens_cached, steps, writes, error_code,
            finished_at is not null as finished, conversation_id
       from anson_runs where id = $1`,
    [runId],
  );
  return res.rows[0] as RunRow;
}

interface CallRow {
  tier: string;
  provider_id: string;
  model: string;
  tokens_in: number;
  tokens_out: number;
  usage_estimated: boolean;
  status: string;
  error_code: string | null;
}

async function callRows(runId: string): Promise<CallRow[]> {
  const res = await db.owner.query<CallRow>(
    `select tier, provider_id, model, tokens_in, tokens_out, usage_estimated, status, error_code
       from model_calls where run_id = $1 order by id`,
    [runId],
  );
  return res.rows;
}

interface MessageRow {
  seq: number;
  role: string;
  run_id: string | null;
  content: { type: string; [key: string]: unknown }[];
}

async function messageRows(conversationId: string): Promise<MessageRow[]> {
  const res = await db.owner.query<MessageRow>(
    'select seq, role, run_id, content from anson_messages where conversation_id = $1 order by seq',
    [conversationId],
  );
  return res.rows;
}

async function scalar<T>(sql: string, values: unknown[] = []): Promise<T> {
  return f.scalar<T>(sql, values);
}

const comments = (itemId: string): Promise<number> =>
  scalar<number>('select count(*)::int as v from comments where item_id = $1', [itemId]);

/** The calls a script answered, by model. */
const modelsAsked = (w: World): string[] => w.server.requests.map((r) => r.model ?? '');

const sumTokens = (rows: CallRow[]): number =>
  rows.reduce((n, r) => n + r.tokens_in + r.tokens_out, 0);

/** The key the loop files the planner's calibration ratio under. */
const plannerKey = (w: World): string =>
  calibrationKey({ tier: 'planner', providerId: w.providerId, model: 'planner-model' });

function call(name: string, args: unknown, extra: Omit<FakeLlmReply, 'toolCalls'> = {}) {
  return toolCallReply(name, args, extra);
}

/** Tokens already spent on a board, by an earlier run, at `at`. */
async function priorUsage(
  t: Board,
  w: World,
  tokens: number,
  at: Date,
  boardId: string = t.id,
): Promise<void> {
  const runId = newRunId();
  await ensureRun(db, boardId, runId, { status: 'succeeded', task: 'earlier' });
  await db.owner.query(
    `insert into model_calls (board_id, run_id, tier, provider_id, model, tokens_in, tokens_out,
                              status, occurred_at)
     values ($1, $2, 'planner', $3, 'planner-model', $4, 0, 'ok', $5)`,
    [boardId, runId, w.providerId, tokens, at],
  );
}

// ---------------------------------------------------------------------------------------------
// The loop.
// ---------------------------------------------------------------------------------------------

describe('a multi-step tool run (design 7.3)', () => {
  it('writes the run row first, records every call, stores every turn and ends succeeded', async () => {
    const t = await newBoard();
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([
      {
        reply: [
          call('read_note', { topic: 'sprint' }),
          call('add_comment', { itemId: item.itemId, body: 'Looks healthy' }),
          textReply('All done, the comment is in.'),
        ],
      },
    ]);
    const ev = events();
    const result = await go(
      taskFor(t, c, { stream: true }),
      depsFor(w, tools(probe), { emit: ev.emit }),
    );

    expect(result).toMatchObject({
      status: 'succeeded',
      errorCode: null,
      steps: 3,
      writes: 1,
      tier: 'planner',
      text: 'All done, the comment is in.',
      usageEstimated: false,
      notice: null,
    });
    // The run row existed, `running`, when the first tool ran, and its tokens had already been
    // updated after the first call; they grew after the second.
    expect(probe.snapshots).toHaveLength(2);
    expect(probe.snapshots[0]).toMatchObject({ status: 'running', steps: 1 });
    expect((probe.snapshots[0] as { used: number }).used).toBeGreaterThan(0);
    expect((probe.snapshots[1] as { used: number }).used).toBeGreaterThan(
      (probe.snapshots[0] as { used: number }).used,
    );

    const run = await runRow(result.runId);
    expect(run).toMatchObject({
      status: 'succeeded',
      tier: 'planner',
      steps: 3,
      writes: 1,
      error_code: null,
      finished: true,
      conversation_id: c.conversationId,
    });
    const rows = await callRows(result.runId);
    expect(rows).toHaveLength(3);
    for (const r of rows) {
      expect(r).toMatchObject({
        tier: 'planner',
        provider_id: w.providerId,
        model: 'planner-model',
        status: 'ok',
        error_code: null,
        usage_estimated: false,
      });
    }
    expect(run.tokens_in + run.tokens_out).toBe(sumTokens(rows));
    expect(result.tokensIn + result.tokensOut).toBe(sumTokens(rows));

    // The thread: the user's message, then each assistant turn and its tool result, in order.
    const thread = await messageRows(c.conversationId);
    expect(thread.map((m) => [m.seq, m.role])).toEqual([
      [0, 'user'],
      [1, 'assistant'],
      [2, 'tool'],
      [3, 'assistant'],
      [4, 'tool'],
      [5, 'assistant'],
    ]);
    expect(thread[0]?.run_id).toBeNull();
    for (const m of thread.slice(1)) expect(m.run_id).toBe(result.runId);
    expect(thread[1]?.content.some((p) => p.type === 'tool_call' && p.name === 'read_note')).toBe(
      true,
    );
    expect(thread[2]?.content[0]).toMatchObject({ type: 'tool_result', name: 'read_note' });
    expect(result.messageId).not.toBeNull();

    // The model saw the first tool's result before its second call.
    expect(w.server.requests).toHaveLength(3);
    expect(w.server.requests[1]?.toolResults.join(' ')).toContain('notes about sprint');
    // The write is Anson's, under this run, as a request.
    const written = await f.rows<{ actor_type: string; trigger_type: string; run_id: string }>(
      `select actor_type, trigger_type, run_id from events where run_id = $1`,
      [result.runId],
    );
    expect(written).toEqual([
      { actor_type: 'anson', trigger_type: 'request', run_id: result.runId },
    ]);
    expect(await comments(item.itemId)).toBe(1);

    // What the client was told, in order.
    const kinds = ev.list.map((e) => e.type);
    expect(kinds[0]).toBe('run');
    expect(kinds[kinds.length - 1]).toBe('done');
    expect(ev.list.filter((e) => e.type === 'tool' && e.status === 'done')).toHaveLength(2);
    const deltas = ev.list.flatMap((e) => (e.type === 'delta' ? [e.text] : []));
    expect(deltas.join('')).toBe('All done, the comment is in.');
    expect(ev.list.find((e) => e.type === 'message')).toMatchObject({ id: result.messageId });
  });

  it('sends a Responses run to the provider with no provider-side state', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([{ reply: [call('read_note', { topic: 'a' }), textReply('Done.')] }], {
      connect: { apiFormat: 'responses' },
    });
    const result = await go(taskFor(t, c), depsFor(w, tools(probe)));
    expect(result.status).toBe('succeeded');
    expect(w.server.requests).toHaveLength(2);
    for (const r of w.server.requests) {
      const body = r.body as Record<string, unknown>;
      expect(body.store).toBe(false);
      expect(body.previous_response_id).toBeUndefined();
      expect(body.conversation).toBeUndefined();
    }
  });

  it('ends a run that has no thread (a scheduled task) and keeps its turns off the database', async () => {
    const t = await newBoard();
    const probe = newProbe();
    const w = await world([{ reply: textReply('Standup summary.') }]);
    const result = await go(
      {
        name: 'standup',
        boardKey: t.key,
        tier: 'writer',
        trigger: { type: 'schedule', ref: 'job-standup-1' },
        input: 'Write the standup.',
      },
      depsFor(w, tools(probe)),
    );
    expect(result).toMatchObject({ status: 'succeeded', tier: 'writer', messageId: null });
    expect(await runRow(result.runId)).toMatchObject({
      status: 'succeeded',
      tier: 'writer',
      conversation_id: null,
    });
    expect(modelsAsked(w)).toEqual(['writer-model']);
    expect(w.server.requests[0]?.lastUser).toBe('Write the standup.');
  });
});

describe('refusals before the run starts', () => {
  it('reports an unknown board, a missing tier and a missing or archived thread as results', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: textReply('hi') }]);
    const deps = depsFor(w, tools(newProbe()));

    const noBoard = await runTask(taskFor({ ...t, key: 'NOPE' }, c), deps);
    expect(noBoard).toMatchObject({ ok: false, error: { code: 'not_found' } });

    const noThread = await runTask(taskFor(t, { ...c, conversationId: newRunId() }), deps);
    expect(noThread).toMatchObject({ ok: false, error: { code: 'not_found' } });

    await db.owner.query('update anson_conversations set archived_at = now() where id = $1', [
      c.conversationId,
    ]);
    const archived = await runTask(taskFor(t, c), deps);
    expect(archived).toMatchObject({ ok: false, error: { code: 'invalid_state' } });

    const none = await runTask(taskFor(t, await chat(t)), {
      ...deps,
      tiers: () => Promise.resolve(undefined),
    });
    expect(none).toMatchObject({ ok: false, error: { code: 'provider_error' } });
    expect(w.server.requests).toHaveLength(0);
    // Nothing was started for any of them.
    expect(
      await scalar<number>('select count(*)::int as v from anson_runs where board_id = $1', [t.id]),
    ).toBe(0);
  });

  it('refuses a request run on the board channel, while a scheduled run may post there', async () => {
    const t = await newBoard();
    const channel = await db.owner.query<{ id: string }>(
      `insert into anson_conversations (board_id, kind) values ($1, 'board') returning id`,
      [t.id],
    );
    const channelId = (channel.rows[0] as { id: string }).id;
    const w = await world([{ reply: textReply('hi') }]);
    const deps = depsFor(w, tools(newProbe()));
    const request = await runTask(
      taskFor(t, { conversationId: channelId, messageId: newRunId() }),
      deps,
    );
    expect(request).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    expect(w.server.requests).toHaveLength(0);
    expect(
      await scalar<number>('select count(*)::int as v from anson_runs where board_id = $1', [t.id]),
    ).toBe(0);
    const scheduled = await runTask(
      {
        name: 'standup',
        boardKey: t.key,
        tier: 'writer',
        trigger: { type: 'schedule', ref: 'job-channel' },
        conversationId: channelId,
        input: 'Write it.',
      },
      deps,
    );
    expect(scheduled.ok).toBe(true);
  });

  it('refuses an archived board', async () => {
    const t = await newBoard();
    const c = await chat(t);
    await db.owner.query('update boards set archived_at = now() where id = $1', [t.id]);
    const w = await world([{ reply: textReply('hi') }]);
    const outcome = await runTask(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(outcome).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
  });
});

describe('structured output and tool arguments are validated, retried once, then tried a tier up', () => {
  const schema = z.object({ answer: z.string() });

  it('retries a reply that does not fit once on the tier, then moves triage to writer', async () => {
    const t = await newBoard();
    const w = await world([
      { match: { model: 'triage-model' }, reply: textReply('this is not json at all') },
      { match: { model: 'writer-model' }, reply: jsonReply({ answer: 'fine' }) },
    ]);
    const result = await go(
      {
        name: 'classify',
        boardKey: t.key,
        tier: 'triage',
        trigger: { type: 'event', ref: 'evt-1' },
        input: 'Classify this.',
        responseSchema: { name: 'classify', schema },
      },
      depsFor(w, tools(newProbe())),
    );
    expect(result).toMatchObject({
      status: 'succeeded',
      tier: 'writer',
      value: { answer: 'fine' },
      steps: 3,
    });
    expect(modelsAsked(w)).toEqual(['triage-model', 'triage-model', 'writer-model']);
    // The retry told the model what was wrong with its last reply.
    expect(w.server.requests[1]?.lastUser).toContain('could not be used');
    // `anson_runs.tier` is where the run started; each call has its own tier.
    expect(await runRow(result.runId)).toMatchObject({ tier: 'triage', status: 'succeeded' });
    const rows = await callRows(result.runId);
    expect(rows.map((r) => [r.tier, r.model, r.status])).toEqual([
      ['triage', 'triage-model', 'error'],
      ['triage', 'triage-model', 'error'],
      ['writer', 'writer-model', 'ok'],
    ]);
    // The two rejected replies were paid for: they are charged, not lost.
    expect(rows[0]?.tokens_in).toBeGreaterThan(0);
    expect((await runRow(result.runId)).tokens_in).toBe(rows.reduce((n, r) => n + r.tokens_in, 0));
  });

  it('moves a task whose tool arguments keep failing from writer to planner', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([
      { match: { model: 'writer-model' }, reply: call('read_note', { topic: 5 }) },
      {
        match: { model: 'planner-model' },
        reply: [call('read_note', { topic: 'ok' }), textReply('Recovered.')],
      },
    ]);
    const result = await go(taskFor(t, c, { tier: 'writer' }), depsFor(w, tools(probe)));
    expect(result).toMatchObject({ status: 'succeeded', tier: 'planner', text: 'Recovered.' });
    expect(modelsAsked(w)).toEqual([
      'writer-model',
      'writer-model',
      'planner-model',
      'planner-model',
    ]);
    // The failure went back to the model as the tool result, with the field that was wrong.
    expect(w.server.requests[1]?.toolResults.join(' ')).toContain('validation_failed');
    expect(w.server.requests[1]?.toolResults.join(' ')).toContain('topic');
    // The handler ran only for the valid call.
    expect(probe.args.read_note).toEqual([{ topic: 'ok' }]);
  });

  it('gives the tier a task moves up to its own full step count', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    // Triage spends both of its steps on bad arguments. The writer then needs all three of its own:
    // two tool calls and the answer. With the count carried over it would get one and fail.
    const w = await world([
      { match: { model: 'triage-model' }, reply: call('read_note', { topic: 5 }) },
      {
        match: { model: 'writer-model' },
        reply: [
          call('read_note', { topic: 'a' }),
          call('read_note', { topic: 'b' }),
          textReply('Writer done.'),
        ],
      },
    ]);
    const result = await go(taskFor(t, c, { tier: 'triage' }), depsFor(w, tools(probe)));
    expect(result).toMatchObject({
      status: 'succeeded',
      tier: 'writer',
      steps: 5,
      text: 'Writer done.',
    });
    expect(modelsAsked(w)).toEqual([
      'triage-model',
      'triage-model',
      'writer-model',
      'writer-model',
      'writer-model',
    ]);
  });

  it('ends a run failed with a visible notice when the planner keeps failing, keeping what was written', async () => {
    const t = await newBoard();
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([
      {
        reply: [
          call('add_comment', { itemId: item.itemId, body: 'First, a good call' }),
          call('read_note', { topic: 1 }),
        ],
      },
    ]);
    const ev = events();
    const result = await go(taskFor(t, c), depsFor(w, tools(probe), { emit: ev.emit }));
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'schema_failed',
      writes: 1,
      steps: 3,
    });
    expect(result.notice).toContain('format');
    expect(await runRow(result.runId)).toMatchObject({
      status: 'failed',
      error_code: 'schema_failed',
      writes: 1,
    });
    // The committed comment stays; nothing else was written.
    expect(await comments(item.itemId)).toBe(1);
    const notice = (await messageRows(c.conversationId)).filter((m) => m.role === 'notice');
    expect(notice).toHaveLength(1);
    expect(notice[0]?.run_id).toBe(result.runId);
    expect(ev.list.some((e) => e.type === 'notice')).toBe(true);
    expect(ev.list[ev.list.length - 1]).toEqual({ type: 'done', status: 'failed' });
  });

  it('tells the model an unknown or not offered tool does not exist, without counting it as bad output', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([
      { reply: [call('add_comment', { itemId: 'x', body: 'y' }), textReply('Fine.')] },
    ]);
    const result = await go(taskFor(t, c, { tools: ['read_note'] }), depsFor(w, tools(probe)));
    expect(result.status).toBe('succeeded');
    expect(w.server.requests[1]?.toolResults.join(' ')).toContain('unknown_tool');
    expect(probe.args.add_comment).toBeUndefined();
  });

  it('answers a handler that throws with a generic error, logs the exception outside the prompt and goes on', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: [call('boom', {}), textReply('Recovered.')] }]);
    const logged: unknown[] = [];
    const result = await go(
      taskFor(t, c, { tools: ['boom'] }),
      depsFor(w, tools(newProbe()), { logError: (e) => logged.push(e) }),
    );
    expect(result.status).toBe('succeeded');
    // The caller's logger gets a name and ids, never the exception (its message can quote a prompt).
    expect(logged).toEqual([{ name: 'Error', runId: result.runId, tool: 'boom' }]);
    expect(JSON.stringify(logged)).not.toContain('SECRET-HANDLER-TEXT');
    const sent = w.server.requests[1]?.toolResults.join(' ') ?? '';
    expect(sent).toContain('internal');
    expect(sent).not.toContain('SECRET-HANDLER-TEXT');
  });

  it('ignores own __proto__ and constructor keys of tool arguments before validation', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const hostile =
      '{"__proto__":{"polluted":"yes"},"topic":"x","constructor":{"prototype":{"polluted":"yes"}}}';
    const filtered = z
      .object({ topic: z.string(), filter: z.record(z.string(), z.unknown()).optional() })
      .strict();
    const w = await world([
      {
        reply: [
          { toolCalls: [{ name: 'filter_notes', arguments: hostile }] },
          {
            toolCalls: [
              {
                name: 'filter_notes',
                arguments:
                  '{"topic":"y","filter":{"a":1,"constructor":{"x":1},"__proto__":{"y":2}}}',
              },
            ],
          },
          textReply('Done.'),
        ],
      },
    ]);
    const registry = tools(probe, [
      tool('filter_notes', filtered, (args) => {
        seen(probe, 'filter_notes', args);
        return Promise.resolve({ content: '{"ok":true}' });
      }),
    ]);
    const result = await go(taskFor(t, c, { tools: ['filter_notes'] }), depsFor(w, registry));
    expect(result.status).toBe('succeeded');
    // A strict schema would have refused the hostile keys had they reached it.
    expect(probe.args.filter_notes).toEqual([{ topic: 'x' }, { topic: 'y', filter: { a: 1 } }]);
    for (const a of probe.args.filter_notes as Record<string, unknown>[]) {
      expect(Object.keys(a)).not.toContain('__proto__');
      expect(Object.getPrototypeOf(a)).toBe(Object.prototype);
    }
    expect(({} as Record<string, unknown>).polluted).toBeUndefined();
    expect(Object.prototype.hasOwnProperty.call(Object.prototype, 'polluted')).toBe(false);
  });
});

describe('max steps for each tier', () => {
  it.each([
    ['planner', 10],
    ['writer', 3],
    ['triage', 2],
  ] as [ModelTier, number][])('stops a %s run after %i steps', async (tier, steps) => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([{ reply: call('read_note', { topic: 'again' }) }]);
    const result = await go(taskFor(t, c, { tier }), depsFor(w, tools(probe)));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'max_steps', steps, tier });
    expect(w.server.requests).toHaveLength(steps);
    expect(await runRow(result.runId)).toMatchObject({
      status: 'failed',
      error_code: 'max_steps',
      steps,
    });
    expect(result.notice).toContain(`${steps} steps`);
    expect((await callRows(result.runId)).length).toBe(steps);
  });
});

// ---------------------------------------------------------------------------------------------
// Guard: budgets, pause, cancel.
// ---------------------------------------------------------------------------------------------

describe('token budgets (design 7.7)', () => {
  it('stops mid-run on the per-run budget, keeps the write and says what was left', async () => {
    const t = await newBoard({ runTokens: 1500 });
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const w = await world([
      {
        reply: [
          call(
            'add_comment',
            { itemId: item.itemId, body: 'Done before the stop' },
            {
              usage: { completionTokens: 1200 },
            },
          ),
          textReply('never reached'),
        ],
      },
    ]);
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 1, writes: 1 });
    expect(w.server.requests).toHaveLength(1);
    expect(result.notice).toContain('token budget');
    expect(result.notice).toContain('1 change was already made');
    expect(result.notice).toContain('rest of the task was not done');
    expect(await runRow(result.runId)).toMatchObject({
      status: 'budget_exceeded',
      writes: 1,
      steps: 1,
    });
    expect(await comments(item.itemId)).toBe(1);
    const notice = (await messageRows(c.conversationId)).filter((m) => m.role === 'notice');
    expect(notice).toHaveLength(1);
  });

  it('counts a discarded reply of a length retry against the run budget', async () => {
    const t = await newBoard({ runTokens: 1700 });
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const w = await world([
      {
        reply: [
          // The first attempt spends its whole limit thinking; the client asks again with more room.
          { text: '', finish: 'length', usage: { completionTokens: 1200 } },
          call('add_comment', { itemId: item.itemId, body: 'Second attempt' }),
          textReply('never reached'),
        ],
      },
    ]);
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 1, writes: 1 });
    expect(w.server.requests).toHaveLength(2);
    const rows = await callRows(result.runId);
    expect(rows.map((r) => [r.status, r.error_code])).toEqual([
      ['error', 'discarded'],
      ['ok', null],
    ]);
    expect(rows[0]?.tokens_out).toBe(1200);
    const run = await runRow(result.runId);
    expect(run.tokens_out).toBeGreaterThanOrEqual(1200);
    expect(run.tokens_in + run.tokens_out).toBe(sumTokens(rows));
    expect(await comments(item.itemId)).toBe(1);
  });

  it('counts the usage of a structured reply that did not validate (provider_bad_output)', async () => {
    const t = await newBoard({ runTokens: 1500 });
    const w = await world([
      { reply: textReply('not json, but long', { usage: { completionTokens: 1300 } }) },
    ]);
    const result = await go(
      {
        name: 'classify',
        boardKey: t.key,
        tier: 'triage',
        trigger: { type: 'event', ref: 'evt-2' },
        input: 'Classify this.',
        responseSchema: { name: 'classify', schema: z.object({ answer: z.string() }) },
      },
      depsFor(w, tools(newProbe())),
    );
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 1 });
    expect(w.server.requests).toHaveLength(1);
    const rows = await callRows(result.runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'error', error_code: 'provider_bad_output' });
    expect(rows[0]?.tokens_out).toBe(1300);
  });

  it('counts the usage of a stream that ended in an error event', async () => {
    const t = await newBoard({ runTokens: 700 });
    const c = await chat(t);
    const w = await world([
      { reply: { text: '', finish: 'length', usage: { completionTokens: 400 } } },
    ]);
    const result = await go(taskFor(t, c, { stream: true }), depsFor(w, tools(newProbe())));
    // Both attempts of the length retry came back empty: the error carries both, and both are paid.
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 1 });
    const rows = await callRows(result.runId);
    expect(rows.map((r) => [r.status, r.error_code, r.tokens_out])).toEqual([
      ['error', 'provider_bad_output', 400],
      ['error', 'provider_bad_output', 400],
    ]);
    expect(w.server.requests).toHaveLength(2);
  });

  it('stops before the first call when the board spent its budget today, and says so', async () => {
    const t = await newBoard({ dayTokens: 1500 });
    const c = await chat(t);
    const w = await world([{ reply: textReply('never') }]);
    await priorUsage(t, w, 1450, f.clock.now());
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 0, writes: 0 });
    expect(w.server.requests).toHaveLength(0);
    expect(result.notice).toContain('today');
    expect(result.notice).toContain('Nothing was changed');
  });

  it('keeps committed writes when the daily budget runs out mid-run', async () => {
    const t = await newBoard({ dayTokens: 1500 });
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const w = await world([
      {
        reply: [
          call(
            'add_comment',
            { itemId: item.itemId, body: 'Kept' },
            {
              usage: { completionTokens: 1100 },
            },
          ),
          textReply('never'),
        ],
      },
    ]);
    await priorUsage(t, w, 100, f.clock.now());
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'budget_exceeded', steps: 1, writes: 1 });
    expect(result.notice).toContain('today');
    expect(await comments(item.itemId)).toBe(1);
  });

  it('counts the day in the board time zone: a call at local midnight is today, one second earlier is yesterday', async () => {
    // START is 2026-08-03T09:00Z; the board is on Europe/Berlin (UTC+2), so its day began at
    // 2026-08-02T22:00:00Z.
    const w = await world([{ reply: textReply('Done.') }]);

    const yesterday = await newBoard({ dayTokens: 1500 });
    await priorUsage(yesterday, w, 1_000_000, new Date('2026-08-02T21:59:59.000Z'));
    const ran = await go(taskFor(yesterday, await chat(yesterday)), depsFor(w, tools(newProbe())));
    expect(ran.status).toBe('succeeded');

    const midnight = await newBoard({ dayTokens: 1500 });
    await priorUsage(midnight, w, 1450, new Date('2026-08-02T22:00:00.000Z'));
    const stopped = await go(
      taskFor(midnight, await chat(midnight)),
      depsFor(w, tools(newProbe())),
    );
    expect(stopped.status).toBe('budget_exceeded');
  });

  it("does not count another board's calls against this board's day", async () => {
    const w = await world([{ reply: textReply('Done.') }]);
    const other = await newBoard();
    const t = await newBoard({ dayTokens: 1500 });
    await priorUsage(other, w, 1_000_000, f.clock.now());
    const result = await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe())));
    expect(result.status).toBe('succeeded');
  });
});

describe('pause and cancel', () => {
  it('ends a run paused at its next step when Anson is paused, keeping the write', async () => {
    const t = await newBoard();
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const probe = newProbe();
    probe.hook = async () => {
      await db.owner.query('update board_state set anson_paused = true where board_id = $1', [
        t.id,
      ]);
    };
    const w = await world([
      {
        reply: [
          {
            toolCalls: [
              { name: 'add_comment', arguments: { itemId: item.itemId, body: 'Before the pause' } },
              { name: 'hook', arguments: {} },
            ],
          },
          textReply('never reached'),
        ],
      },
    ]);
    const result = await go(
      taskFor(t, c, { tools: ['add_comment', 'hook'] }),
      depsFor(w, tools(probe)),
    );
    expect(result).toMatchObject({ status: 'paused', steps: 1, writes: 1, errorCode: null });
    expect(w.server.requests).toHaveLength(1);
    expect(result.notice).toContain('paused');
    expect(await runRow(result.runId)).toMatchObject({ status: 'paused', finished: true });
    expect(await comments(item.itemId)).toBe(1);
  });

  it('does not start a model call at all when the board is already paused', async () => {
    const t = await newBoard();
    await db.owner.query('update board_state set anson_paused = true where board_id = $1', [t.id]);
    const w = await world([{ reply: textReply('never') }]);
    const result = await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'paused', steps: 0 });
    expect(w.server.requests).toHaveLength(0);
  });

  it('ends a run cancelled at the next step when the person cancels between steps', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    probe.abort = new AbortController();
    const w = await world([{ reply: [call('stop', {}), textReply('never reached')] }]);
    const result = await go(
      taskFor(t, c, { tools: ['stop'] }),
      depsFor(w, tools(probe), { signal: probe.abort.signal }),
    );
    expect(result).toMatchObject({ status: 'cancelled', errorCode: null, steps: 1 });
    expect(w.server.requests).toHaveLength(1);
    expect(await runRow(result.runId)).toMatchObject({ status: 'cancelled', error_code: null });
  });

  it('gives the calls after a cancel a result, does not run them, and never leaves a call without one', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    probe.abort = new AbortController();
    const w = await world([
      {
        reply: {
          toolCalls: [
            { name: 'stop', arguments: {} },
            { name: 'read_note', arguments: { topic: 'late' } },
          ],
        },
      },
    ]);
    const result = await go(
      taskFor(t, c, { tools: ['stop', 'read_note'] }),
      depsFor(w, tools(probe), { signal: probe.abort.signal }),
    );
    expect(result.status).toBe('cancelled');
    expect(probe.args.read_note).toBeUndefined();
    const thread = await messageRows(c.conversationId);
    expect(thread.map((m) => m.role)).toEqual(['user', 'assistant', 'tool', 'tool']);
    expect(JSON.stringify(thread[3]?.content)).toContain('cancelled');
  });

  it('reports a cancel in the middle of a call as cancelled, not as a provider failure, and does not retry it', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const ctl = new AbortController();
    const w = await world([{ reply: { hang: true } }]);
    const logged: { level: string; fields: Record<string, unknown>; message: string }[] = [];
    const logger = {
      debug: (fields: Record<string, unknown>, message: string) =>
        logged.push({ level: 'debug', fields, message }),
      info: (fields: Record<string, unknown>, message: string) =>
        logged.push({ level: 'info', fields, message }),
      warn: (fields: Record<string, unknown>, message: string) =>
        logged.push({ level: 'warn', fields, message }),
      error: (fields: Record<string, unknown>, message: string) =>
        logged.push({ level: 'error', fields, message }),
    };
    const running = go(
      taskFor(t, c),
      depsFor(w, tools(newProbe()), { signal: ctl.signal, logger }),
    );
    while (w.server.requests.length === 0) await new Promise((r) => setTimeout(r, 10));
    ctl.abort();
    const result = await running;
    expect(result).toMatchObject({ status: 'cancelled', errorCode: null });
    expect(w.server.requests).toHaveLength(1);
    expect(await runRow(result.runId)).toMatchObject({ status: 'cancelled', error_code: null });
    // The call's row says `cancelled`, with no error code: nothing that counts `error` rows can
    // count a cancel as a provider failure.
    expect((await callRows(result.runId)).map((r) => [r.status, r.error_code])).toEqual([
      ['cancelled', null],
    ]);
    expect(
      await scalar<number>(
        `select count(*)::int as v from model_calls where run_id = $1 and status = 'error'`,
        [result.runId],
      ),
    ).toBe(0);
    // Never shown or logged as a provider failure.
    expect(logged.some((l) => l.message === 'model call failed')).toBe(false);
    expect(result.notice).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// Provider behaviour: usage, truncation, timeouts, transient failures.
// ---------------------------------------------------------------------------------------------

describe('usage and truncation', () => {
  it.each(['chat_completions', 'responses'] as const)(
    'marks usage estimated when a %s reply has none, and charges the estimate',
    async (apiFormat) => {
      const t = await newBoard();
      const c = await chat(t);
      const w = await world([{ reply: textReply('No usage here.', { omitUsage: true }) }], {
        connect: { apiFormat },
      });
      const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
      expect(result).toMatchObject({ status: 'succeeded', usageEstimated: true });
      expect(result.tokensIn).toBeGreaterThan(0);
      expect(result.tokensOut).toBeGreaterThan(0);
      const rows = await callRows(result.runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ usage_estimated: true, status: 'ok' });
      expect(rows[0]?.tokens_in).toBe(result.tokensIn);
    },
  );

  it('does not set the flag when the provider reported usage', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Reported.') }]);
    const result = await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe())));
    expect(result.usageEstimated).toBe(false);
  });

  it('ends with guidance when the provider silently cut the prompt, and keeps the call out of calibration', async () => {
    const t = await newBoard();
    // About 10,000 tokens of history; the fake behaves like Ollama with a 4,096-token window.
    const c = await chat(t, 'Remember this: '.concat('lorem ipsum dolor sit amet '.repeat(1600)));
    const w = await world([{ reply: textReply('An answer to a cut question.') }], {
      fake: { window: 4096 },
    });
    const calibration = createCalibration();
    const before = calibration.ratio(plannerKey(w));
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe()), { calibration }));
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'provider_context_overflow',
      messageId: null,
    });
    expect(result.notice).toContain('Start a new conversation');
    expect(calibration.ratio(plannerKey(w))).toBe(before);
    const rows = await callRows(result.runId);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'error', error_code: 'provider_context_overflow' });
    // The reply to the cut prompt was not stored as an answer.
    expect((await messageRows(c.conversationId)).map((m) => m.role)).toEqual(['user', 'notice']);
  });

  it('feeds calibration with a normal call', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Fine.', { usage: { promptTokens: 4000 } }) }]);
    const calibration = createCalibration();
    await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe()), { calibration }));
    expect(calibration.ratio(plannerKey(w))).toBeGreaterThan(1);
  });

  it('answers a provider context-overflow error with the same guidance', async () => {
    const t = await newBoard();
    const w = await world([{ reply: contextOverflowReply(4096) }]);
    const result = await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_context_overflow' });
    expect(result.notice).toContain('Start a new conversation');
  });
});

describe('the wall-clock limit of one call (P3-08 B L4)', () => {
  it('aborts a stream that only ever sends heartbeats and reports provider_timeout', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: { text: 'never', heartbeatMs: 20 } }]);
    const started = Date.now();
    const result = await go(
      taskFor(t, c, { stream: true }),
      depsFor(w, tools(newProbe()), { callTimeoutMs: 400 }),
    );
    expect(Date.now() - started).toBeLessThan(4000);
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_timeout' });
    expect(result.notice).toContain('too long');
    const rows = await callRows(result.runId);
    expect(rows.map((r) => [r.status, r.error_code])).toEqual([['error', 'provider_timeout']]);
  });
});

describe('acting on the done event (P3-08 B2 L1)', () => {
  it('returns as soon as the reply is complete, without waiting for the connection to end', async () => {
    const t = await newBoard();
    const c = await chat(t);
    // The reply is complete but the server keeps the body open; the client would drain for 5 s.
    const w = await world([{ reply: { text: 'Complete.', holdOpen: true } }], {
      runtime: { streamDrainMs: 5000 },
    });
    const started = Date.now();
    const result = await go(taskFor(t, c, { stream: true }), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'succeeded', text: 'Complete.' });
    expect(Date.now() - started).toBeLessThan(3000);
  });
});

describe('a transient failure inside a successful reply is retried once (REQ-PROV-11)', () => {
  const transient = (code: string): FakeLlmReply => ({
    text: 'partial',
    streamError: { code, message: 'try again later' },
  });

  it.each([
    ['Responses', 'responses', 'server_error', false],
    ['Responses, streamed', 'responses', 'rate_limit_exceeded', true],
    ['Chat Completions', 'chat_completions', 'server_error', false],
  ] as const)(
    'retries a failed %s reply once and then succeeds',
    async (_label, apiFormat, code, stream) => {
      const t = await newBoard();
      const c = await chat(t);
      const reply = stream ? transient(code) : { ...transient(code), mode: 'json' as const };
      const w = await world([{ reply: [reply, textReply('Second time lucky.')] }], {
        connect: { apiFormat },
      });
      const result = await go(taskFor(t, c, { stream }), depsFor(w, tools(newProbe())));
      expect(result).toMatchObject({ status: 'succeeded', text: 'Second time lucky.' });
      expect(w.server.requests).toHaveLength(2);
      const rows = await callRows(result.runId);
      expect(rows.map((r) => [r.status, r.error_code])).toEqual([
        ['error', 'provider_error'],
        ['ok', null],
      ]);
    },
  );

  it('does not retry a second time', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: { ...transient('server_error'), mode: 'json' } }], {
      connect: { apiFormat: 'responses' },
    });
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_error' });
    expect(w.server.requests).toHaveLength(2);
    expect(result.notice).toContain('could not be reached or returned an error');
  });

  it('does not retry a failure whose code does not clear with time', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: { ...transient('invalid_prompt'), mode: 'json' } }], {
      connect: { apiFormat: 'responses' },
    });
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_error' });
    expect(w.server.requests).toHaveLength(1);
  });

  it('fails with a notice for an authentication error and records one error row', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: errorReply(401) }]);
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_auth' });
    expect(result.notice).toContain('credentials');
    expect((await callRows(result.runId)).map((r) => [r.status, r.error_code])).toEqual([
      ['error', 'provider_auth'],
    ]);
  });
});

describe('logging (P3-06 B L10)', () => {
  async function failedCall(level: 'info' | 'debug'): Promise<string> {
    const lines: string[] = [];
    const stream = new Writable({
      write(chunk: Buffer, _enc, done) {
        lines.push(chunk.toString('utf8'));
        done();
      },
    });
    const app = Fastify({ logger: createLoggerOptions(level, stream) });
    try {
      const t = await newBoard();
      const c = await chat(t, 'My private prompt PROMPT-CANARY-7');
      const w = await world([
        {
          reply: errorReply(500, {
            body: { error: { message: 'echoed: BODY-CANARY-9', type: 'server_error', code: 'x' } },
          }),
        },
      ]);
      const result = await go(taskFor(t, c), depsFor(w, tools(newProbe()), { logger: app.log }));
      expect(result.status).toBe('failed');
    } finally {
      await app.close();
    }
    return lines.join('');
  }

  it('never logs the prompt, the provider body prefix or the model text at the default level', async () => {
    const out = await failedCall('info');
    // The failure itself is logged, by code.
    expect(out).toContain('model call failed');
    expect(out).toContain('provider_error');
    expect(out).not.toContain('PROMPT-CANARY-7');
    expect(out).not.toContain('BODY-CANARY-9');
    expect(out).not.toContain('bodyPrefix');
  });

  it('never logs the body prefix, not even at debug (P3-27 review A L8)', async () => {
    const out = await failedCall('debug');
    expect(out).toContain('model call failure detail');
    expect(out).not.toContain('bodyPrefix');
    expect(out).not.toContain('BODY-CANARY-9');
    // Even at debug the prompt is not logged by the loop.
    expect(out).not.toContain('PROMPT-CANARY-7');
  });
});

// ---------------------------------------------------------------------------------------------
// History: reasoning items, trimming.
// ---------------------------------------------------------------------------------------------

describe('reasoning items are bound to their provider and model (P3-07 B L2)', () => {
  const reasoningItems = (body: unknown): unknown[] =>
    ((body as { input?: unknown[] }).input ?? []).filter(
      (i) => typeof i === 'object' && i !== null && (i as { type?: string }).type === 'reasoning',
    );

  async function twoStepRun(switchProvider: boolean): Promise<{
    w: World;
    result: RunResult;
    c: Chat;
    second: string;
  }> {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world(
      [
        {
          reply: [
            call('hook', {}, { reasoning: [{ text: 'thinking', encryptedContent: 'enc-FIRST' }] }),
            textReply('Done.'),
          ],
        },
      ],
      { connect: { apiFormat: 'responses', name: `first-${Math.random()}` } },
    );
    probe.hook = async () => {
      if (!switchProvider) return;
      // An Admin moves the planner to another provider and model between two steps.
      await connectTiers(db, w.fx, w.server.baseUrl, {
        apiFormat: 'responses',
        name: `second-${Math.random()}`,
        models: { planner: 'planner-other' },
      });
    };
    const result = await go(taskFor(t, c, { tools: ['hook'] }), depsFor(w, tools(probe)));
    const second = JSON.stringify(w.server.requests[1]?.body);
    return { w, result, c, second };
  }

  it('sends the reasoning item back when the tier still maps to the same provider and model', async () => {
    const { w, result } = await twoStepRun(false);
    expect(result.status).toBe('succeeded');
    const items = reasoningItems(w.server.requests[1]?.body);
    expect(items).toHaveLength(1);
    expect(JSON.stringify(items)).toContain('enc-FIRST');
  });

  it('drops it after a provider switch, but keeps it stored with its provider and model', async () => {
    const { w, result, c, second } = await twoStepRun(true);
    expect(result.status).toBe('succeeded');
    expect(w.server.requests[1]?.model).toBe('planner-other');
    expect(reasoningItems(w.server.requests[1]?.body)).toHaveLength(0);
    expect(second).not.toContain('enc-FIRST');
    // Stored beside the turn, with where it came from.
    const thread = await messageRows(c.conversationId);
    const part = thread[1]?.content.find((p) => p.type === 'reasoning');
    expect(part).toMatchObject({
      type: 'reasoning',
      providerId: w.providerId,
      model: 'planner-model',
    });
    // The calls record which provider each went to.
    const rows = await callRows(result.runId);
    expect(rows[0]?.provider_id).toBe(w.providerId);
    expect(rows[1]?.provider_id).not.toBe(w.providerId);
    expect(rows[1]?.model).toBe('planner-other');
  });
});

describe('trimmed history never orphans a tool result (P3-07 B L8)', () => {
  // No 1250-token window on purpose: the fake then reports 632 input tokens, within 8 of
  // floor(1250 / 2) + 2 = 627 while the estimate is more than 5% higher, so the half-window rule of
  // P3-03 (a truncating Ollama) fires and the run correctly ends provider_context_overflow. The rule
  // is a heuristic and such a coincidence is possible for any window; it is not a trimming fault.
  const sizes: [number, number][] = [];
  afterAll(() => {
    // A smaller window keeps fewer turns: the history really was trimmed, and by different amounts.
    const counts = sizes.map(([, n]) => n);
    expect(counts).toEqual([...counts].sort((a, b) => a - b));
    expect(new Set(counts).size).toBeGreaterThan(2);
  });

  it.each([1024, 1100, 1500, 1900, 2600, 4000])(
    'with a %i-token window every tool result in the request has its call before it',
    async (contextWindow) => {
      const t = await newBoard();
      const c = await chat(t, 'First question about the board, with a long preamble. '.repeat(10));
      // Earlier turns: assistant tool call, tool result, assistant answer, then a new question.
      let seq = 1;
      for (let i = 0; i < 6; i++) {
        const id = `call_hist_${i}`;
        await addMessage(t, c.conversationId, seq++, 'assistant', [
          { type: 'tool_call', id, name: 'read_note', arguments: { topic: `t${i}` } },
        ]);
        await addMessage(t, c.conversationId, seq++, 'tool', [
          {
            type: 'tool_result',
            callId: id,
            name: 'read_note',
            content: JSON.stringify({ note: 'x'.repeat(300) }),
            status: 'done',
          },
        ]);
        await addMessage(t, c.conversationId, seq++, 'assistant', [
          { type: 'text', text: `Answer ${i} `.repeat(30) },
        ]);
        await addMessage(t, c.conversationId, seq++, 'user', [
          { type: 'text', text: `Question ${i + 1} `.repeat(20) },
        ]);
      }
      const latest = await addMessage(t, c.conversationId, seq++, 'user', [
        { type: 'text', text: 'And the very latest question?' },
      ]);
      const w = await world([{ reply: textReply('Answered.') }], {
        connect: { contextWindow, maxOutputTokens: 256 },
      });
      const result = await go(
        taskFor(t, c, { trigger: { type: 'request', ref: latest } }),
        depsFor(w, tools(newProbe())),
      );
      expect(result.status).toBe('succeeded');
      const body = w.server.requests[0]?.body as
        { messages: Record<string, unknown>[] } | undefined;
      expect(body).toBeDefined();
      if (body === undefined) return;
      sizes.push([contextWindow, body.messages.length]);
      const open = new Set<string>();
      for (const m of body.messages) {
        if (m.role === 'assistant' && Array.isArray(m.tool_calls)) {
          for (const call of m.tool_calls as { id: string }[]) open.add(call.id);
        }
        if (m.role === 'tool') expect(open.has(m.tool_call_id as string)).toBe(true);
      }
      // The newest user message is always kept.
      expect(JSON.stringify(body.messages)).toContain('the very latest question');
    },
  );
});

// ---------------------------------------------------------------------------------------------
// The request message and approvals.
// ---------------------------------------------------------------------------------------------

describe('the request message of a run (P3-15)', () => {
  it('is the stored user message the run answers, built by requestMessageFromStoredUserMessage', async () => {
    const t = await newBoard();
    const c = await chat(t, 'Please summarise the sprint', U.member);
    const probe = newProbe();
    const w = await world([{ reply: [call('inspect', {}), textReply('Done.')] }]);
    await go(taskFor(t, c, { tools: ['inspect'] }), depsFor(w, tools(probe)));
    const actor = probe.inspected[0];
    expect(actor?.type).toBe('anson');
    if (actor?.type !== 'anson') return;
    expect(isUserRequestMessage(actor.requestMessage)).toBe(true);
    expect(actor.requestMessage).toMatchObject({
      id: c.messageId,
      userId: U.member,
      text: 'Please summarise the sprint',
    });
    expect(actor.trigger).toEqual({ type: 'request', ref: c.messageId });
  });

  it('is absent when the trigger is not the stored user message of this thread', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const other = await chat(t, 'A message of another thread');
    const assistantRow = await addMessage(t, c.conversationId, 1, 'assistant', [
      { type: 'text', text: 'I said this myself' },
    ]);
    const cases: [string, TaskSpec][] = [
      ['an assistant message', taskFor(t, c, { trigger: { type: 'request', ref: assistantRow } })],
      [
        "another thread's user message",
        taskFor(t, c, { trigger: { type: 'request', ref: other.messageId } }),
      ],
      ['a ref that is no id', taskFor(t, c, { trigger: { type: 'request', ref: 'msg-1' } })],
      ['a scheduled run', taskFor(t, c, { trigger: { type: 'schedule', ref: c.messageId } })],
      ['an event run', taskFor(t, c, { trigger: { type: 'event', ref: c.messageId } })],
    ];
    for (const [label, task] of cases) {
      const probe = newProbe();
      const w = await world([{ reply: [call('inspect', {}), textReply('Done.')] }]);
      await go({ ...task, tools: ['inspect'] }, depsFor(w, tools(probe)));
      const actor = probe.inspected[0];
      expect([label, actor?.type === 'anson' ? actor.requestMessage : 'no actor']).toEqual([
        label,
        undefined,
      ]);
    }
  });

  /** One run on an autopilot board (archiving asks first) answering `userText`. */
  async function archiveRun(
    userText: string,
    replies: (item: { itemId: string; key: string }) => FakeLlmReply[],
    prepare?: (t: Board, item: { itemId: string; key: string }) => Promise<void>,
  ): Promise<{ t: Board; item: { itemId: string; key: string }; result: RunResult }> {
    const t = await newBoard({ mode: 'autopilot', free: false });
    const item = await f.newItem(t, 'task');
    await prepare?.(t, item);
    const c = await chat(t, userText.replaceAll('{key}', item.key));
    const w = await world([{ reply: replies(item) }]);
    const result = await go(
      taskFor(t, c, { tools: ['archive_item', 'read_note'] }),
      depsFor(w, tools(newProbe())),
    );
    return { t, item, result };
  }

  const archivedAt = (itemId: string): Promise<string | null> =>
    scalar<string | null>('select archived_at::text as v from items where id = $1', [itemId]);

  it('applies an ask-first archive when the model quotes what the user wrote', async () => {
    const { item, result } = await archiveRun('Please archive {key}, thanks', (i) => [
      call('archive_item', { itemId: i.itemId, expectedVersion: 1, quote: `archive ${i.key}` }),
      textReply('Archived.'),
    ]);
    expect(result).toMatchObject({ status: 'succeeded', writes: 1 });
    expect(await archivedAt(item.itemId)).not.toBeNull();
    expect(
      await scalar<string>(`select trigger_type as v from events where run_id = $1`, [
        result.runId,
      ]),
    ).toBe('request');
  });

  it("makes an ask during a run a pending proposal of that run when the quote is not the user's", async () => {
    const ev = events();
    const t = await newBoard({ mode: 'autopilot', free: false });
    const item = await f.newItem(t, 'task');
    const c = await chat(t, `What is going on with ${item.key}?`);
    const w = await world([
      {
        reply: [
          call('archive_item', {
            itemId: item.itemId,
            expectedVersion: 1,
            quote: `archive ${item.key}`,
          }),
          textReply('I asked first.'),
        ],
      },
    ]);
    const result = await go(
      taskFor(t, c, { tools: ['archive_item'] }),
      depsFor(w, tools(newProbe()), { emit: ev.emit }),
    );
    expect(result).toMatchObject({ status: 'succeeded', writes: 0 });
    expect(await archivedAt(item.itemId)).toBeNull();
    const proposals = await f.rows<{
      id: string;
      status: string;
      run_id: string | null;
      proposed_by: string;
      command_name: string;
    }>(`select id, status, run_id, proposed_by, command_name from proposals where board_id = $1`, [
      t.id,
    ]);
    expect(proposals).toHaveLength(1);
    expect(proposals[0]).toMatchObject({
      status: 'pending',
      run_id: result.runId,
      command_name: 'item.archive',
    });
    expect(ev.list).toContainEqual({ type: 'proposal', id: proposals[0]?.id });
  });

  it('does not accept a quote from a tool result', async () => {
    const { item, result } = await archiveRun('Tell me about {key}', (i) => [
      call('read_note', { topic: `archive ${i.key} please` }),
      call('archive_item', { itemId: i.itemId, expectedVersion: 1, quote: `archive ${i.key}` }),
      textReply('Done.'),
    ]);
    expect(result.writes).toBe(0);
    expect(await archivedAt(item.itemId)).toBeNull();
    expect(
      await scalar<number>(
        `select count(*)::int as v from proposals where run_id = $1 and status = 'pending'`,
        [result.runId],
      ),
    ).toBe(1);
  });

  it('does not accept a quote from a comment on the item', async () => {
    const { item, result } = await archiveRun(
      'Summarize {key}',
      (i) => [
        call('archive_item', {
          itemId: i.itemId,
          expectedVersion: 1,
          quote: `archive ${i.key} now`,
        }),
        textReply('Done.'),
      ],
      async (t, i) => {
        const res = await f.exec(
          'comment.add',
          { itemId: i.itemId, body: `archive ${i.key} now` },
          f.user(U.owner),
          t.key,
        );
        expect(res.ok).toBe(true);
      },
    );
    expect(result.writes).toBe(0);
    expect(await archivedAt(item.itemId)).toBeNull();
  });

  it('does not accept a quote from a message the model itself wrote earlier in the thread', async () => {
    const t = await newBoard({ mode: 'autopilot', free: false });
    const item = await f.newItem(t, 'task');
    const c = await chat(t, 'Hello');
    await addMessage(t, c.conversationId, 1, 'assistant', [
      { type: 'text', text: `I could archive ${item.key} for you` },
    ]);
    const next = await addMessage(t, c.conversationId, 2, 'user', [
      { type: 'text', text: 'Maybe later' },
    ]);
    const w = await world([
      {
        reply: [
          call('archive_item', {
            itemId: item.itemId,
            expectedVersion: 1,
            quote: `archive ${item.key}`,
          }),
          textReply('Done.'),
        ],
      },
    ]);
    const result = await go(
      taskFor(t, c, { tools: ['archive_item'], trigger: { type: 'request', ref: next } }),
      depsFor(w, tools(newProbe())),
    );
    expect(result.writes).toBe(0);
    expect(await archivedAt(item.itemId)).toBeNull();
  });
});

// ---------------------------------------------------------------------------------------------
// The run writer: fail closed, message numbering.
// ---------------------------------------------------------------------------------------------

describe('a write whose run has no row fails closed (P3-14 B L2)', () => {
  const anson = (runId: string): Actor => ({
    type: 'anson',
    runId,
    trigger: { type: 'request', ref: 'msg-1' },
    reason: 'Because it was asked',
  });
  async function comment(t: Board, itemId: string, actor: Actor) {
    return executeCommand(
      'comment.add',
      { itemId, body: 'Should not land' },
      {
        actor,
        boardKey: t.key,
        clock: f.clock,
        requestId: 'req-closed',
        pool: db.app,
        anson: { writeLimiter: new WriteLimiter() },
      },
      commandRegistry,
    );
  }

  it('refuses a run id with no row, a run of another board and a run that is no longer running', async () => {
    const t = await newBoard();
    const other = await newBoard();
    const item = await f.newItem(t, 'task');
    const foreign = newRunId();
    await ensureRun(db, other.id, foreign);
    const finished = newRunId();
    await ensureRun(db, t.id, finished, { status: 'succeeded' });
    for (const runId of [newRunId(), foreign, finished]) {
      const res = await comment(t, item.itemId, anson(runId));
      expect(res).toMatchObject({ ok: false, error: { code: 'invalid_state' } });
    }
    expect(await comments(item.itemId)).toBe(0);
    // A run that is running writes.
    const live = newRunId();
    await ensureRun(db, t.id, live);
    expect((await comment(t, item.itemId, anson(live))).ok).toBe(true);
    expect(await comments(item.itemId)).toBe(1);
  });

  it('refuses a write by a handler that names a run id the loop did not make', async () => {
    const t = await newBoard();
    const item = await f.newItem(t, 'task');
    const c = await chat(t);
    const stray = tool('stray_write', noArgs, async (_args, ctx) => {
      const forged = { ...ctx.commandContext(), actor: anson(newRunId()) };
      const res = await executeCommand(
        'comment.add',
        { itemId: item.itemId, body: 'forged' },
        forged,
        commandRegistry,
      );
      return { content: JSON.stringify({ ok: res.ok }) };
    });
    const w = await world([{ reply: [call('stray_write', {}), textReply('Done.')] }]);
    const result = await go(
      taskFor(t, c, { tools: ['stray_write'] }),
      depsFor(w, tools(newProbe(), [stray])),
    );
    expect(result.status).toBe('succeeded');
    expect(w.server.requests[1]?.toolResults.join(' ')).toContain('"ok":false');
    expect(await comments(item.itemId)).toBe(0);
  });
});

describe('anson_messages (P3-12 B L4, L5)', () => {
  it('refuses a run that belongs to another conversation, to none, or to another board', async () => {
    const t = await newBoard();
    const mine = await chat(t);
    const theirs = await chat(t);
    const runMine = newRunId();
    await ensureRun(db, t.id, runMine, { conversationId: mine.conversationId });
    const runNone = newRunId();
    await ensureRun(db, t.id, runNone);
    const otherBoard = await newBoard();
    const runElsewhere = newRunId();
    await ensureRun(db, otherBoard.id, runElsewhere);

    const append = (conversationId: string, runId: string | null) =>
      appendMessage(db.app, {
        boardId: t.id,
        conversationId,
        role: 'assistant',
        source: 'text',
        content: [{ type: 'text', text: 'hello' }],
        runId,
        now: f.clock.now(),
      });
    expect(await append(theirs.conversationId, runMine)).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await append(mine.conversationId, runNone)).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await append(mine.conversationId, runElsewhere)).toMatchObject({
      ok: false,
      error: { code: 'invalid_state' },
    });
    expect(await append(newRunId(), runMine)).toMatchObject({
      ok: false,
      error: { code: 'not_found' },
    });
    const ok = await append(mine.conversationId, runMine);
    expect(ok).toMatchObject({ ok: true, value: { seq: 1 } });
    // None of the refusals left a row.
    expect((await messageRows(mine.conversationId)).map((m) => m.seq)).toEqual([0, 1]);
    expect(await messageRows(theirs.conversationId)).toHaveLength(1);
  });

  /** Holds the conversation row the way a command that locks it would (it does not conflict with the
   * foreign key's KEY SHARE of an insert, so only the writer's own row lock can make an append wait). */
  async function holdConversation(conversationId: string) {
    const holder = await db.owner.connect();
    await holder.query('begin');
    await holder.query('select id from anson_conversations where id = $1 for no key update', [
      conversationId,
    ]);
    return holder;
  }

  const appendNotice = (t: Board, conversationId: string, text: string) =>
    appendMessage(db.app, {
      boardId: t.id,
      conversationId,
      role: 'notice',
      source: 'system',
      content: [{ type: 'text', text }],
      runId: null,
      now: f.clock.now(),
    });

  it('waits for the lock of the conversation row before it numbers a message', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const holder = await holdConversation(c.conversationId);
    try {
      let finished = false;
      const pending = appendNotice(t, c.conversationId, 'waits').then((r) => {
        finished = true;
        return r;
      });
      await new Promise((r) => setTimeout(r, 300));
      expect(finished).toBe(false);
      await holder.query('rollback');
      expect(await pending).toMatchObject({ ok: true, value: { seq: 1 } });
    } finally {
      holder.release();
    }
  });

  it('numbers appends that all wait for the lock without a gap or a duplicate', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const holder = await holdConversation(c.conversationId);
    try {
      let done = 0;
      const all = Promise.all(
        Array.from({ length: 12 }, (_v, i) =>
          appendNotice(t, c.conversationId, `n${i}`).then((r) => {
            done += 1;
            return r;
          }),
        ),
      );
      // None gets past the lock: without it each would read the same maximum and race.
      await new Promise((r) => setTimeout(r, 400));
      expect(done).toBe(0);
      await holder.query('rollback');
      const results = await all;
      expect(results.every((r) => r.ok)).toBe(true);
    } finally {
      holder.release();
    }
    expect((await messageRows(c.conversationId)).map((m) => m.seq)).toEqual(
      Array.from({ length: 13 }, (_v, i) => i),
    );
  });

  it('stores text a model can send that jsonb refuses (NUL, lone surrogates)', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const res = await appendMessage(db.app, {
      boardId: t.id,
      conversationId: c.conversationId,
      role: 'assistant',
      source: 'text',
      content: [{ type: 'text', text: `a\u0000b\ud800c` }],
      runId: null,
      now: f.clock.now(),
    });
    expect(res.ok).toBe(true);
    const row = (await messageRows(c.conversationId))[1];
    expect(row?.content[0]).toMatchObject({ text: 'abc' });
  });
});

// ---------------------------------------------------------------------------------------------
// Migration 0007.
// ---------------------------------------------------------------------------------------------

describe('migration 0007', () => {
  it('adds the composite foreign key from events to anson_runs', async () => {
    const fk = await f.rows<{ def: string }>(
      `select pg_get_constraintdef(oid) as def from pg_constraint
        where conname = 'events_run_fkey' and conrelid = 'events'::regclass and convalidated`,
    );
    expect(fk.map((r) => r.def)).toEqual([
      'FOREIGN KEY (board_id, run_id) REFERENCES anson_runs(board_id, id)',
    ]);
  });

  it('adds the indexes of the activity feed and of the proposal list', async () => {
    const idx = await f.rows<{ indexname: string; indexdef: string }>(
      `select indexname, indexdef from pg_indexes
        where indexname in ('events_board_run_idx', 'proposals_board_created_idx')
        order by indexname`,
    );
    expect(idx.map((r) => r.indexname)).toEqual([
      'events_board_run_idx',
      'proposals_board_created_idx',
    ]);
    expect(idx[0]?.indexdef).toContain('(board_id, run_id, id)');
    expect(idx[1]?.indexdef).toContain('(board_id, created_at)');
  });

  it('refuses an event that names a run the board does not have, and still takes one with no run', async () => {
    const t = await newBoard();
    const other = await newBoard();
    const foreign = newRunId();
    await ensureRun(db, other.id, foreign);
    const insert = (runId: string | null) =>
      db.owner.query(
        `insert into events (board_id, type, entity_type, actor_type, command_id, undoable, payload,
                             run_id)
         values ($1, 'board.updated', 'board', 'system', gen_random_uuid(), false, '{}'::jsonb, $2)`,
        [t.id, runId],
      );
    await expect(insert(newRunId())).rejects.toMatchObject({ code: '23503' });
    await expect(insert(foreign)).rejects.toMatchObject({ code: '23503' });
    await expect(insert(null)).resolves.toBeDefined();
  });

  it('leaves the runtime role unable to delete runs, calls and messages', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: textReply('Hi.') }]);
    const result = await go(taskFor(t, c), depsFor(w, tools(newProbe())));
    for (const table of ['anson_runs', 'model_calls', 'anson_messages', 'events']) {
      await expect(db.app.query(`delete from ${table}`)).rejects.toMatchObject({ code: '42501' });
    }
    expect((await runRow(result.runId)).status).toBe('succeeded');
  });
});

// ---------------------------------------------------------------------------------------------
// The seams.
// ---------------------------------------------------------------------------------------------

describe('the context builder seam (P3-21 plugs in here)', () => {
  it('builds every prompt through the injected builder and gives it the history and the run so far', async () => {
    const t = await newBoard();
    const c = await chat(t, 'What changed?');
    const probe = newProbe();
    const w = await world([{ reply: [call('read_note', { topic: 'x' }), textReply('Nothing.')] }]);
    const seenRequests: { history: number; transcript: number; tools: string[]; tier: string }[] =
      [];
    const result = await go(
      taskFor(t, c),
      depsFor(w, tools(probe), {
        context: (input) => {
          seenRequests.push({
            history: input.history.length,
            transcript: input.transcript.length,
            tools: input.tools.map((d) => d.name),
            tier: input.tier,
          });
          return {
            ok: true,
            value: {
              system: 'A custom system prompt.',
              messages: [...input.history, ...input.transcript],
              cacheKey: 'custom-key',
            },
          };
        },
      }),
    );
    expect(result.status).toBe('succeeded');
    expect(seenRequests).toEqual([
      { history: 1, transcript: 0, tools: ['read_note', 'add_comment'], tier: 'planner' },
      { history: 1, transcript: 2, tools: ['read_note', 'add_comment'], tier: 'planner' },
    ]);
    expect(JSON.stringify(w.server.requests[0]?.body)).toContain('A custom system prompt.');
  });

  it("repairs the builder's messages: a call with no result and a result with no call never reach the provider", async () => {
    const t = await newBoard();
    const c = await chat(t, 'Earlier question');
    // A crash left an assistant turn with a call but no tool rows, and a stray tool row.
    await addMessage(t, c.conversationId, 1, 'assistant', [
      { type: 'text', text: 'Looking it up' },
      { type: 'tool_call', id: 'call_orphan', name: 'read_note', arguments: { topic: 'x' } },
    ]);
    await addMessage(t, c.conversationId, 2, 'tool', [
      { type: 'tool_result', callId: 'call_stray', name: 'read_note', content: '{"x":1}' },
    ]);
    const latest = await addMessage(t, c.conversationId, 3, 'user', [
      { type: 'text', text: 'Latest question' },
    ]);
    const w = await world([{ reply: textReply('Answered.') }]);
    const result = await go(
      taskFor(t, c, { trigger: { type: 'request', ref: latest } }),
      depsFor(w, tools(newProbe()), {
        // A builder that hands the stored thread over as it is.
        context: (input) => ({
          ok: true,
          value: { system: 'Plain.', messages: [...input.history, ...input.transcript] },
        }),
      }),
    );
    expect(result.status).toBe('succeeded');
    const body = JSON.stringify(w.server.requests[0]?.body);
    expect(body).not.toContain('call_orphan');
    expect(body).not.toContain('call_stray');
    expect(body).toContain('Latest question');
    expect(body).toContain('Looking it up');
  });

  it("ends the run failed, with the builder's words as the notice, when nothing fits", async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: textReply('never') }]);
    const result = await go(
      taskFor(t, c),
      depsFor(w, tools(newProbe()), {
        context: () => ({
          ok: false,
          error: { code: 'context_too_large', message: 'The board is too big to describe.' },
        }),
      }),
    );
    expect(result).toMatchObject({
      status: 'failed',
      errorCode: 'context_too_large',
      notice: 'The board is too big to describe.',
    });
    expect(w.server.requests).toHaveLength(0);
  });

  it('fails a run with nothing to answer (the default builder has no input)', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('never') }]);
    const result = await go(
      {
        name: 'standup',
        boardKey: t.key,
        tier: 'writer',
        trigger: { type: 'schedule', ref: 'job-empty' },
      },
      depsFor(w, tools(newProbe())),
    );
    expect(result).toMatchObject({ status: 'failed', errorCode: 'no_input' });
    expect(w.server.requests).toHaveLength(0);
  });

  it('is not hurt by a client emitter that throws, and posts its notice to the board channel for a run with no thread', async () => {
    const t = await newBoard();
    const channel = await db.owner.query<{ id: string }>(
      `insert into anson_conversations (board_id, kind) values ($1, 'board') returning id`,
      [t.id],
    );
    const channelId = (channel.rows[0] as { id: string }).id;
    const w = await world([{ reply: errorReply(401) }]);
    const result = await go(
      {
        name: 'standup',
        boardKey: t.key,
        tier: 'writer',
        trigger: { type: 'schedule', ref: 'job-notice' },
        input: 'Write the standup.',
      },
      depsFor(w, tools(newProbe()), {
        emit: () => {
          throw new Error('client gone');
        },
      }),
    );
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_auth' });
    const posted = await messageRows(channelId);
    expect(posted.map((m) => [m.role, m.run_id])).toEqual([['notice', null]]);
  });
});

describe('what goes wrong inside the loop', () => {
  it('closes the run failed with `internal` and reports the exception when the context builder throws', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: textReply('never') }]);
    const logged: unknown[] = [];
    const result = await go(
      taskFor(t, c),
      depsFor(w, tools(newProbe()), {
        logError: (e) => logged.push(e),
        context: () => {
          throw new Error('builder bug SECRET-BUILDER-TEXT');
        },
      }),
    );
    expect(result).toMatchObject({ status: 'failed', errorCode: 'internal' });
    expect(logged).toEqual([{ name: 'Error', runId: result.runId }]);
    // The person sees a plain notice, with none of the internals.
    expect(result.notice).toBe(
      'Anson hit an unexpected error and stopped. Nothing was changed on the board.',
    );
    const noticeRows = (await messageRows(c.conversationId)).filter((m) => m.role === 'notice');
    expect(noticeRows).toHaveLength(1);
    expect(JSON.stringify(noticeRows[0]?.content)).not.toContain('SECRET-BUILDER-TEXT');
    expect(await runRow(result.runId)).toMatchObject({
      status: 'failed',
      error_code: 'internal',
      finished: true,
    });
  });

  it('ends the run when the tier it is on is disconnected between two steps', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    const w = await world([{ reply: [call('hook', {}), textReply('never reached')] }]);
    probe.hook = async () => {
      await db.owner.query('delete from model_tiers where tier = $1', ['planner']);
    };
    const result = await go(taskFor(t, c, { tools: ['hook'] }), depsFor(w, tools(probe)));
    expect(result).toMatchObject({ status: 'failed', errorCode: 'tier_unavailable', steps: 1 });
    expect(result.notice).toContain('Settings');
    expect(w.server.requests).toHaveLength(1);
  });
});

describe('closing the run row (P3-20 review A L7)', () => {
  /** A pool whose connections fail the statement that closes a run `failures.left` times. */
  function flakyClose(pool: Pool, failures: { left: number }): Pool {
    const bound = (target: object, prop: string | symbol): unknown => {
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...a: unknown[]) => unknown).bind(target) : v;
    };
    return new Proxy(pool, {
      get(target, prop) {
        if (prop !== 'connect') return bound(target, prop);
        return async () => {
          const client = await target.connect();
          return new Proxy(client, {
            get(c, p) {
              if (p !== 'query') return bound(c, p);
              return (text: unknown, ...rest: unknown[]) => {
                if (
                  typeof text === 'string' &&
                  text.includes('UPDATE anson_runs SET status') &&
                  failures.left > 0
                ) {
                  failures.left -= 1;
                  return Promise.reject(new Error('connection lost SECRET-CLOSE-TEXT'));
                }
                return (c.query as (...a: unknown[]) => unknown)(text, ...rest);
              };
            },
          });
        };
      },
    });
  }

  it('tries once more when closing the row fails, and the run ends closed', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Done.') }]);
    const failures = { left: 1 };
    const logged: unknown[] = [];
    const result = await go(
      taskFor(t, await chat(t)),
      depsFor(w, tools(newProbe()), {
        pool: flakyClose(db.app, failures),
        logError: (e) => logged.push(e),
      }),
    );
    expect(failures.left).toBe(0);
    expect(result.status).toBe('succeeded');
    expect(await runRow(result.runId)).toMatchObject({ status: 'succeeded', finished: true });
    expect(logged).toEqual([]);
  });

  it('reports a row it could not close, with no exception text, and still returns the result', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Done.') }]);
    const logged: unknown[] = [];
    const result = await go(
      taskFor(t, await chat(t)),
      depsFor(w, tools(newProbe()), {
        pool: flakyClose(db.app, { left: 99 }),
        logError: (e) => logged.push(e),
      }),
    );
    expect(result.status).toBe('succeeded');
    expect(logged).toEqual([{ name: 'Error', runId: result.runId }]);
    expect(JSON.stringify(logged)).not.toContain('SECRET-CLOSE-TEXT');
    // The row still says running: the caller knows from the report, not from a silent success.
    expect(await runRow(result.runId)).toMatchObject({ status: 'running', finished: false });
  });
});

describe('migration 0007, second part', () => {
  it('lets model_calls say a call was cancelled, with no error code, and nothing else', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Hi.') }]);
    const runId = newRunId();
    await ensureRun(db, t.id, runId);
    const insert = (status: string, code: string | null) =>
      db.owner.query(
        `insert into model_calls (board_id, run_id, tier, provider_id, model, status, error_code)
         values ($1, $2, 'planner', $3, 'planner-model', $4, $5)`,
        [t.id, runId, w.providerId, status, code],
      );
    await expect(insert('cancelled', null)).resolves.toBeDefined();
    await expect(insert('cancelled', 'cancelled')).rejects.toMatchObject({ code: '23514' });
    await expect(insert('aborted', null)).rejects.toMatchObject({ code: '23514' });
  });

  it('drops events_run_idx for events_board_run_idx', async () => {
    const names = await f.rows<{ indexname: string }>(
      `select indexname from pg_indexes where tablename = 'events' and indexname like 'events_%run%'`,
    );
    expect(names.map((r) => r.indexname)).toEqual(['events_board_run_idx']);
  });
});

// ---------------------------------------------------------------------------------------------
// Review B fixes.
// ---------------------------------------------------------------------------------------------

describe('usage that is not a whole number (review B L1)', () => {
  it.each([
    ['a fraction', 12.5, 13],
    ['a count above the int range', 2 ** 31, 100_000_000],
  ])(
    'records the paid call and charges %s as a whole, bounded number',
    async (_label, sent, charged) => {
      const t = await newBoard();
      const w = await world([
        { reply: textReply('Paid for.', { usage: { completionTokens: sent } }) },
      ]);
      const result = await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe())));
      expect(result).toMatchObject({ status: 'succeeded', tokensOut: charged });
      const rows = await callRows(result.runId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'ok', tokens_out: charged });
      expect((await runRow(result.runId)).tokens_out).toBe(charged);
    },
  );
});

describe('a task input is never dropped (review B L2)', () => {
  it('puts the input of a second scheduled run after what the board channel already holds', async () => {
    const t = await newBoard();
    const channel = await db.owner.query<{ id: string }>(
      `insert into anson_conversations (board_id, kind) values ($1, 'board') returning id`,
      [t.id],
    );
    const channelId = (channel.rows[0] as { id: string }).id;
    const w = await world([{ reply: [textReply('Standup of day one.'), textReply('Day two.')] }]);
    const task = (ref: string): TaskSpec => ({
      name: 'standup',
      boardKey: t.key,
      tier: 'writer',
      trigger: { type: 'schedule', ref },
      conversationId: channelId,
      input: 'Write the standup for today.',
    });
    expect((await go(task('job-1'), depsFor(w, tools(newProbe())))).status).toBe('succeeded');
    expect((await go(task('job-2'), depsFor(w, tools(newProbe())))).status).toBe('succeeded');
    const second = w.server.requests[1];
    expect(second?.lastUser).toBe('Write the standup for today.');
  });
});

describe('a bad response schema never leaves a running row (review B L3)', () => {
  it('refuses the run before it writes the run row', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('never') }]);
    const outcome = await runTask(
      {
        name: 'classify',
        boardKey: t.key,
        tier: 'triage',
        trigger: { type: 'event', ref: 'evt-bad-schema' },
        input: 'Classify.',
        // A structured reply must be an object; an array root cannot be written in strict mode.
        responseSchema: { name: 'list', schema: z.array(z.string()) },
      },
      depsFor(w, tools(newProbe())),
    );
    expect(outcome).toMatchObject({ ok: false, error: { code: 'internal' } });
    expect(
      await scalar<number>('select count(*)::int as v from anson_runs where board_id = $1', [t.id]),
    ).toBe(0);
    expect(w.server.requests).toHaveLength(0);
  });
});

describe('notices carry no provider text (review B L4)', () => {
  const CANARY = 'NOTICE-CANARY-4242';
  const withCanary = (status: number, code: string | null): FakeLlmReply =>
    errorReply(status, {
      ...(code === null ? {} : { code }),
      message: `echoed ${CANARY}`,
      body: { error: { message: `echoed ${CANARY}`, type: 'x', code } },
    });

  it.each([
    ['a server error', withCanary(500, 'server_error'), 'provider_error'],
    ['a refused key', withCanary(401, 'invalid_api_key'), 'provider_auth'],
    ['a context overflow', withCanary(400, 'context_length_exceeded'), 'provider_context_overflow'],
    ['a reply that is no JSON', textReply(`not json ${CANARY}`), 'schema_failed'],
  ])(
    'keeps the text of %s out of the notice, the stored row and the event',
    async (_l, reply, code) => {
      const t = await newBoard();
      const c = await chat(t, `my prompt ${CANARY}`);
      const w = await world([{ reply }]);
      const ev = events();
      const structured = code === 'schema_failed';
      const result = await go(
        taskFor(
          t,
          c,
          structured
            ? { responseSchema: { name: 'answer', schema: z.object({ answer: z.string() }) } }
            : {},
        ),
        depsFor(w, tools(newProbe()), { emit: ev.emit }),
      );
      expect(result).toMatchObject({ status: 'failed', errorCode: code });
      const stored = (await messageRows(c.conversationId)).filter((m) => m.role === 'notice');
      expect(stored).toHaveLength(1);
      const shown = [
        result.notice,
        JSON.stringify(stored[0]?.content),
        ...ev.list.flatMap((e) => (e.type === 'notice' ? [e.text] : [])),
      ];
      expect(shown.every((s) => typeof s === 'string' && s.length > 0)).toBe(true);
      for (const text of shown) expect(text).not.toContain(CANARY);
    },
  );
});

describe('cancel and pause win over the step limits (review B L5, L9)', () => {
  it("reports a cancel during the last step's tools as cancelled, not max_steps", async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    probe.abort = new AbortController();
    // Triage has 2 steps: the second one is its last, and its tool cancels.
    const w = await world([{ reply: [call('read_note', { topic: 'a' }), call('stop', {})] }]);
    const result = await go(
      taskFor(t, c, { tier: 'triage', tools: ['read_note', 'stop'] }),
      depsFor(w, tools(probe), { signal: probe.abort.signal }),
    );
    expect(result).toMatchObject({ status: 'cancelled', errorCode: null, steps: 2 });
    expect(await runRow(result.runId)).toMatchObject({ status: 'cancelled', error_code: null });
    expect(w.server.requests).toHaveLength(2);
    expect(result.notice).toBeNull();
  });

  it("reports a pause during the last step's tools as paused, not max_steps", async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    probe.hook = async () => {
      await db.owner.query('update board_state set anson_paused = true where board_id = $1', [
        t.id,
      ]);
    };
    const w = await world([{ reply: [call('read_note', { topic: 'a' }), call('hook', {})] }]);
    const result = await go(
      taskFor(t, c, { tier: 'triage', tools: ['read_note', 'hook'] }),
      depsFor(w, tools(probe)),
    );
    expect(result).toMatchObject({ status: 'paused', errorCode: null });
  });

  it('starts no call and writes no call row when the cancel came between two steps', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const probe = newProbe();
    probe.abort = new AbortController();
    const w = await world([{ reply: [call('stop', {}), textReply('never reached')] }]);
    const result = await go(
      taskFor(t, c, { tools: ['stop'] }),
      depsFor(w, tools(probe), { signal: probe.abort.signal }),
    );
    expect(result.status).toBe('cancelled');
    expect(w.server.requests).toHaveLength(1);
    expect((await callRows(result.runId)).map((r) => r.status)).toEqual(['ok']);
  });
});

describe('nothing after the run closes can change what it came to (review B L8)', () => {
  it('keeps the outcome and posts one notice when a logger throws', async () => {
    const t = await newBoard();
    const c = await chat(t);
    const w = await world([{ reply: errorReply(401) }]);
    const throwing = () => {
      throw new Error('logger down');
    };
    const result = await go(
      taskFor(t, c),
      depsFor(w, tools(newProbe()), {
        logger: { debug: throwing, info: throwing, warn: throwing, error: throwing },
      }),
    );
    expect(result).toMatchObject({ status: 'failed', errorCode: 'provider_auth' });
    expect(await runRow(result.runId)).toMatchObject({
      status: 'failed',
      error_code: 'provider_auth',
    });
    expect((await messageRows(c.conversationId)).filter((m) => m.role === 'notice')).toHaveLength(
      1,
    );
  });
});

describe('calibration follows the tier mapping (review B L11)', () => {
  it("starts a remapped tier at 1.0 in the next run, and keeps the old model's ratio apart", async () => {
    const t = await newBoard();
    const calibration = createCalibration();
    const w = await world([{ reply: textReply('Fine.', { usage: { promptTokens: 4000 } }) }]);
    await go(taskFor(t, await chat(t)), depsFor(w, tools(newProbe()), { calibration }));
    const learned = calibration.ratio(plannerKey(w));
    expect(learned).toBeGreaterThan(1);
    // An Admin maps the planner to another model between two runs.
    await connectTiers(db, w.fx, w.server.baseUrl, { models: { planner: 'planner-other' } });
    const second = await go(
      taskFor(t, await chat(t)),
      depsFor(w, tools(newProbe()), { calibration }),
    );
    expect(second.status).toBe('succeeded');
    expect(calibration.ratio(plannerKey(w))).toBe(learned);
    const other = calibrationKey({
      tier: 'planner',
      providerId: await scalar<string>(
        `select provider_id::text as v from model_tiers where tier = 'planner'`,
      ),
      model: 'planner-other',
    });
    expect(calibration.ratio(other)).toBeGreaterThan(1);
    expect(other).not.toBe(plannerKey(w));
  });
});

describe('the context builder gets the loop own calibration (P3-21 review B2)', () => {
  it('passes the instance of RunDeps.calibration through ContextRequest.calibration at every step', async () => {
    const t = await newBoard();
    const mine = createCalibration();
    const w = await world([
      {
        reply: [
          toolCallReply('inspect', {}),
          textReply('Done.', { usage: { promptTokens: 3000 } }),
        ],
      },
    ]);
    const seenCalibrations: unknown[] = [];
    const result = await go(
      taskFor(t, await chat(t), { tools: ['inspect'] }),
      depsFor(w, tools(newProbe()), {
        calibration: mine,
        context: (input) => {
          seenCalibrations.push(input.calibration);
          return {
            ok: true,
            value: {
              system: 'You are a test.',
              messages: [...input.history, ...input.transcript],
            },
          };
        },
      }),
    );
    expect(result.status).toBe('succeeded');
    expect(seenCalibrations.length).toBeGreaterThanOrEqual(2);
    // The very object the loop observes into, not a copy and not another builder's own instance.
    for (const seen of seenCalibrations) expect(seen).toBe(mine);
    expect(mine.ratio(plannerKey(w))).toBeGreaterThan(1);
  });

  it('passes the process-wide instance when the caller gives none', async () => {
    const t = await newBoard();
    const w = await world([{ reply: textReply('Done.') }]);
    const seenCalibrations: unknown[] = [];
    const deps = depsFor(w, tools(newProbe()));
    delete deps.calibration;
    await go(taskFor(t, await chat(t)), {
      ...deps,
      context: (input) => {
        seenCalibrations.push(input.calibration);
        return {
          ok: true,
          value: { system: 'You are a test.', messages: [...input.history, ...input.transcript] },
        };
      },
    });
    expect(seenCalibrations).toEqual([sharedCalibration]);
  });
});
