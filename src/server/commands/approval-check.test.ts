import type { AutonomyActionType } from '../../shared/autonomy';
import type { Tx } from '../db/tx';
import type { ApprovalCall, AnsonRunContext } from './anson-actor';
import { ACTION_KEYWORDS, confirmsUserRequest } from './approval';
import { commandRegistry } from './registry';
import { requestMessageFromStoredUserMessage } from './request-message';
import type { StoredMessage, UserRequestMessage } from './request-message';
import type { AnyCommandDef } from './types';

/**
 * The production `ApprovedTypesCheck` behind the pipeline's seam (design 7.6, 8.2): the trigger and
 * the request message, the commands that can be approved, and the requester check. The text
 * rules are in `approval.test.ts`; the real pipeline is in `test/integration/approval.int.test.ts`.
 */

const USER = '27000000-0000-4000-8000-000000000001';
const BOARD_ID = '37000000-0000-4000-8000-000000000001';

interface FakeTx {
  tx: Tx;
  sql: string[];
}

/** A transaction that answers the two reads of the role check. */
function fakeTx(
  options: {
    active?: boolean;
    kind?: string;
    role?: string | null;
    boardId?: string;
    failUsers?: boolean;
  } = {},
): FakeTx {
  const sql: string[] = [];
  const tx = {
    query(text: string) {
      sql.push(text);
      if (/SAVEPOINT/u.test(text)) return Promise.resolve([]);
      if (text.includes('FROM users')) {
        if (options.failUsers === true) return Promise.reject(new Error('relation is broken'));
        return Promise.resolve([
          { is_active: options.active ?? true, kind: options.kind ?? 'human' },
        ]);
      }
      return Promise.resolve([
        {
          id: options.boardId ?? BOARD_ID,
          key: 'DEMO',
          version: 1,
          archived: false,
          anson_paused: false,
          member_role: options.role === undefined ? 'member' : options.role,
        },
      ]);
    },
  } as unknown as Tx;
  return { tx, sql };
}

interface CallOptions {
  command?: string;
  types?: AutonomyActionType[];
  state?: unknown;
  input?: unknown;
  quote?: string | undefined;
  text?: string;
  userId?: string;
  trigger?: 'request' | 'schedule' | 'event';
  /** The ref of the trigger (default: the id of the message, `m1`). */
  ref?: string;
  message?: boolean;
  tx?: FakeTx;
}

function callFor(o: CallOptions = {}): { call: ApprovalCall; tx: FakeTx } {
  const tx = o.tx ?? fakeTx();
  const def = commandRegistry.get(o.command ?? 'item.archive') as AnyCommandDef;
  const state = o.state ?? { item: { key: 'DEMO-9' }, descendants: [], withParent: new Set() };
  const ctx = {
    actor: {
      type: 'anson',
      runId: '47000000-0000-4000-8000-000000000001',
      trigger: { type: o.trigger ?? 'request', ref: o.ref ?? 'm1' },
      reason: 'because',
      ...(o.message === false
        ? {}
        : {
            requestMessage: requestMessageFromStoredUserMessage({
              id: 'm1',
              role: 'user',
              userId: o.userId ?? USER,
              text: o.text ?? 'Please archive DEMO-9',
            }),
          }),
      ...('quote' in o && o.quote === undefined
        ? {}
        : { confirmsUserRequest: o.quote ?? 'archive DEMO-9' }),
    },
    boardKey: 'DEMO',
    board: { id: BOARD_ID, key: 'DEMO' },
  } as unknown as AnsonRunContext;
  return {
    tx,
    call: {
      tx: tx.tx,
      ctx,
      def,
      input: o.input ?? { itemId: 'x', expectedVersion: 1 },
      state,
      actionTypes: o.types ?? ['archive_item'],
    },
  };
}

describe('confirmsUserRequest (the production ApprovedTypesCheck)', () => {
  it('returns the confirmed type for a good quote from a member', async () => {
    const { call } = callFor();
    expect([...(await confirmsUserRequest(call))]).toEqual(['archive_item']);
  });

  it('returns only the types the quote confirms', async () => {
    const { call } = callFor({ types: ['archive_item', 'change_scope_active'] });
    expect([...(await confirmsUserRequest(call))]).toEqual(['archive_item']);
    const both = callFor({
      types: ['archive_item', 'change_scope_active'],
      quote: 'remove DEMO-9',
      text: 'Please remove DEMO-9',
    });
    expect([...(await confirmsUserRequest(both.call))].sort()).toEqual([
      'archive_item',
      'change_scope_active',
    ]);
  });

  it('confirms an owner as well, and nobody else', async () => {
    expect((await confirmsUserRequest(callFor({ tx: fakeTx({ role: 'owner' }) }).call)).size).toBe(
      1,
    );
    for (const role of ['viewer', null]) {
      expect((await confirmsUserRequest(callFor({ tx: fakeTx({ role }) }).call)).size).toBe(0);
    }
    expect((await confirmsUserRequest(callFor({ tx: fakeTx({ active: false }) }).call)).size).toBe(
      0,
    );
    expect((await confirmsUserRequest(callFor({ tx: fakeTx({ kind: 'anson' }) }).call)).size).toBe(
      0,
    );
    expect((await confirmsUserRequest(callFor({ userId: 'not-a-uuid' }).call)).size).toBe(0);
  });

  it('does not accept a membership of another board', async () => {
    const other = fakeTx({ boardId: '37000000-0000-4000-8000-0000000000ff' });
    expect((await confirmsUserRequest(callFor({ tx: other }).call)).size).toBe(0);
  });

  it('reads the database only after the text passed', async () => {
    const wrongItem = callFor({ quote: 'archive DEMO-8', text: 'archive DEMO-8' });
    expect((await confirmsUserRequest(wrongItem.call)).size).toBe(0);
    const noQuote = callFor({ quote: undefined });
    expect((await confirmsUserRequest(noQuote.call)).size).toBe(0);
    const noMessage = callFor({ message: false });
    expect((await confirmsUserRequest(noMessage.call)).size).toBe(0);
    const scheduled = callFor({ trigger: 'schedule' });
    expect((await confirmsUserRequest(scheduled.call)).size).toBe(0);
    for (const c of [wrongItem, noQuote, noMessage, scheduled]) expect(c.tx.sql).toEqual([]);
    const good = callFor();
    await confirmsUserRequest(good.call);
    expect(good.tx.sql.length).toBeGreaterThan(0);
  });

  it('never confirms a create call, draft_story or create_task, whatever the quote', async () => {
    const create = (command: string, types: AutonomyActionType[]) =>
      callFor({
        command,
        types,
        state: undefined,
        input: { type: 'story', title: 'x' },
        quote: 'create DEMO-9',
        text: 'please create DEMO-9',
      });
    for (const types of [
      ['draft_story'],
      ['create_task'],
      ['create_task', 'change_scope_active'],
    ] as const) {
      const c = create('item.create', [...types]);
      expect((await confirmsUserRequest(c.call)).size).toBe(0);
      expect(c.tx.sql).toEqual([]);
    }
    // Even a quote that fits the other type of an archive call does not upgrade a draft_story ask.
    const mixed = callFor({ types: ['archive_item', 'draft_story'] });
    expect((await confirmsUserRequest(mixed.call)).size).toBe(0);
  });

  it('never confirms memory writes or the style guide', async () => {
    for (const types of [
      ['remember'],
      ['archive_item', 'remember'],
      ['update_style_guide'],
    ] as const) {
      const c = callFor({ types: [...types] });
      expect((await confirmsUserRequest(c.call)).size).toBe(0);
    }
  });

  it('confirms nothing for a command that names no target', async () => {
    const c = callFor({ command: 'item.rank', types: ['archive_item'] });
    expect((await confirmsUserRequest(c.call)).size).toBe(0);
  });

  it('uses the sprint name for sprint commands', async () => {
    const start = callFor({
      command: 'sprint.start',
      types: ['commit_sprint'],
      state: { sprint: { name: 'Sprint 12' } },
      quote: 'start the sprint',
      text: 'Hi, start the sprint now',
    });
    expect([...(await confirmsUserRequest(start.call))]).toEqual(['commit_sprint']);
    const complete = callFor({
      command: 'sprint.complete',
      types: ['complete_sprint'],
      state: { sprint: { name: 'Sprint 12' } },
      quote: 'complete sprint 12',
      text: 'please complete Sprint 12',
    });
    expect([...(await confirmsUserRequest(complete.call))]).toEqual(['complete_sprint']);
    const planning = callFor({
      command: 'sprint.start',
      types: ['commit_sprint'],
      state: { sprint: { name: 'Sprint 12' } },
      quote: 'start sprint',
      text: 'Let us start sprint planning',
    });
    expect((await confirmsUserRequest(planning.call)).size).toBe(0);
  });

  it('falls back to an empty set when anything throws', async () => {
    const throwing = callFor({ state: {} });
    expect((await confirmsUserRequest(throwing.call)).size).toBe(0);
    const brokenTx = {
      query: () => Promise.reject(new Error('connection lost')),
    } as unknown as Tx;
    const { call } = callFor();
    expect((await confirmsUserRequest({ ...call, tx: brokenTx })).size).toBe(0);
  });
});

describe('the destination of the call (assign and move)', () => {
  const ANA = '27000000-0000-4000-8000-0000000000a1';
  const BOB = '27000000-0000-4000-8000-0000000000b2';
  const assign = (assignee: string, quote: string, userId = USER) =>
    callFor({
      command: 'item.assign',
      types: ['assign'],
      state: {
        item: { key: 'DEMO-9' },
        destination: {
          names: assignee === ANA ? ['Ana Smith', 'asmith', '@asmith'] : ['Bob Brown', 'bbrown'],
          others: assignee === ANA ? ['Bob Brown', 'bbrown'] : ['Ana Smith', 'asmith'],
          userId: assignee,
        },
      },
      quote,
      text: `Please ${quote} now`,
      userId,
    });
  const move = (column: string, quote: string) =>
    callFor({
      command: 'item.move',
      types: ['change_scope_active'],
      state: {
        item: { key: 'DEMO-9' },
        target: {
          name: column,
          otherNames: ['To Do', 'In Progress', 'Done'].filter((c) => c !== column),
        },
      },
      quote,
      text: `Please ${quote}`,
    });

  it('confirms an assign that names the person of the call, not another one', async () => {
    const ana = assign(ANA, 'assign DEMO-9 to Ana Smith');
    expect([...(await confirmsUserRequest(ana.call))]).toEqual(['assign']);
    const wrong = assign(BOB, 'assign DEMO-9 to Ana Smith');
    expect((await confirmsUserRequest(wrong.call)).size).toBe(0);
    expect(wrong.tx.sql).toEqual([]);
    expect((await confirmsUserRequest(assign(BOB, 'assign DEMO-9 to bbrown').call)).size).toBe(1);
  });

  it('knows "me" for the requester only', async () => {
    // The requester is the assignee: "me" is the person of the call.
    const mine = assign(USER, 'assign DEMO-9 to me');
    expect((await confirmsUserRequest(mine.call)).size).toBe(1);
    // Someone else is the assignee: "me" is the requester, so it is not the call's person.
    const theirs = assign(ANA, 'assign DEMO-9 to me');
    expect((await confirmsUserRequest(theirs.call)).size).toBe(0);
    expect(theirs.tx.sql).toEqual([]);
    // Another requester says "me" for a call that assigns the first one.
    const other = assign(USER, 'assign DEMO-9 to me', '27000000-0000-4000-8000-0000000000c3');
    expect((await confirmsUserRequest(other.call)).size).toBe(0);
  });

  it('confirms a move to the right column only', async () => {
    const right = move('In Progress', 'move DEMO-9 to In Progress');
    expect([...(await confirmsUserRequest(right.call))]).toEqual(['change_scope_active']);
    const wrong = move('Done', 'move DEMO-9 to In Progress');
    expect((await confirmsUserRequest(wrong.call)).size).toBe(0);
    expect(wrong.tx.sql).toEqual([]);
    const none = move('Done', 'move DEMO-9');
    expect((await confirmsUserRequest(none.call)).size).toBe(0);
  });

  const assignTo = (
    destination: { names: string[]; others: string[]; userId: string },
    quote: string,
    userId = USER,
  ) =>
    callFor({
      command: 'item.assign',
      types: ['assign'],
      state: { item: { key: 'DEMO-9' }, destination },
      quote,
      text: `Please ${quote}`,
      userId,
    });

  it('never confirms a name that the call lists as another candidate too (the others)', async () => {
    const ambiguous = {
      names: ['Ana Smith', 'asmith', '@asmith'],
      others: ['ana smith'],
      userId: ANA,
    };
    const byName = assignTo(ambiguous, 'assign DEMO-9 to Ana Smith');
    expect((await confirmsUserRequest(byName.call)).size).toBe(0);
    expect(byName.tx.sql).toEqual([]);
    // The username is not among the others, so it still confirms.
    expect(
      (await confirmsUserRequest(assignTo(ambiguous, 'assign DEMO-9 to asmith').call)).size,
    ).toBe(1);
    const clear = { ...ambiguous, others: [] };
    expect(
      (await confirmsUserRequest(assignTo(clear, 'assign DEMO-9 to Ana Smith').call)).size,
    ).toBe(1);
  });

  it('does not take "me" when a member is called "me": the pronoun would name two people', async () => {
    const names = ['Ana Smith', 'asmith', '@asmith'];
    // The requester is the assignee: "me" confirms ...
    const mine = assignTo({ names, others: ['Bob Brown'], userId: USER }, 'assign DEMO-9 to me');
    expect((await confirmsUserRequest(mine.call)).size).toBe(1);
    // ... unless another member is called "me" (display name or username, any case).
    for (const other of ['me', 'ME', ' Me ']) {
      const taken = assignTo(
        { names, others: [other, 'Bob Brown'], userId: USER },
        'assign DEMO-9 to me',
      );
      expect((await confirmsUserRequest(taken.call)).size).toBe(0);
      expect(taken.tx.sql).toEqual([]);
    }
    // The assignee called "me" is not "me" for anyone, the requester or not.
    const self = { names: ['me', 'asmith'], others: ['Bob Brown'] };
    expect(
      (await confirmsUserRequest(assignTo({ ...self, userId: ANA }, 'assign DEMO-9 to me').call))
        .size,
    ).toBe(0);
    expect(
      (await confirmsUserRequest(assignTo({ ...self, userId: USER }, 'assign DEMO-9 to me').call))
        .size,
    ).toBe(0);
    // The name is folded like the message: " ME " is "me" too.
    const loud = { names: [' ME ', 'asmith'], others: [] };
    expect(
      (await confirmsUserRequest(assignTo({ ...loud, userId: USER }, 'assign DEMO-9 to me').call))
        .size,
    ).toBe(0);
    // Their username still names them.
    expect(
      (
        await confirmsUserRequest(
          assignTo({ ...self, userId: ANA }, 'assign DEMO-9 to asmith').call,
        )
      ).size,
    ).toBe(1);
  });

  it('only counts the keywords of the command: "move" does not approve a change of points', async () => {
    const points = (quote: string) =>
      callFor({
        command: 'item.update',
        types: ['change_scope_active'],
        state: { item: { key: 'DEMO-9' } },
        quote,
        text: `Please ${quote}`,
      });
    for (const quote of ['move DEMO-9', 'remove DEMO-9', 'add DEMO-9']) {
      const c = points(quote);
      expect((await confirmsUserRequest(c.call)).size).toBe(0);
      expect(c.tx.sql).toEqual([]);
    }
    for (const quote of ['estimate DEMO-9', 'resize DEMO-9']) {
      expect([...(await confirmsUserRequest(points(quote).call))]).toEqual(['change_scope_active']);
    }
  });

  it('gives a proposal for an unarchive that asks, whatever the quote', async () => {
    for (const quote of ['add DEMO-9', 'include DEMO-9', 'unarchive DEMO-9']) {
      const c = callFor({
        command: 'item.unarchive',
        types: ['change_scope_active'],
        state: { item: { key: 'DEMO-9' }, descendants: [], withParent: new Set() },
        quote,
        text: `Please ${quote}`,
      });
      expect((await confirmsUserRequest(c.call)).size).toBe(0);
      expect(c.tx.sql).toEqual([]);
    }
  });

  it('gives a proposal for an assign that clears the assignee or has no destination', async () => {
    const clear = callFor({
      command: 'item.assign',
      types: ['assign'],
      state: { item: { key: 'DEMO-9' }, destination: null },
      quote: 'assign DEMO-9',
      text: 'Please assign DEMO-9',
    });
    expect((await confirmsUserRequest(clear.call)).size).toBe(0);
    expect(clear.tx.sql).toEqual([]);
  });

  it('gives a proposal for a sprint change, whatever the quote', async () => {
    const sprint = callFor({
      command: 'item.setSprint',
      types: ['change_scope_active'],
      state: { item: { key: 'DEMO-9' } },
      quote: 'add DEMO-9',
      text: 'Please add DEMO-9',
    });
    expect((await confirmsUserRequest(sprint.call)).size).toBe(0);
  });
});

describe('the request message must be the one that started the run (review B L-B5)', () => {
  it('confirms when the trigger names the message', async () => {
    const { call } = callFor({ ref: 'm1' });
    expect(call.ctx.actor).toMatchObject({ trigger: { type: 'request', ref: 'm1' } });
    expect((await confirmsUserRequest(call)).size).toBe(1);
  });

  it('proposes, and reads nothing, when the trigger names another message', async () => {
    const other = callFor({ ref: 'm2' });
    expect((await confirmsUserRequest(other.call)).size).toBe(0);
    expect(other.tx.sql).toEqual([]);
    const empty = callFor({ ref: '' });
    expect((await confirmsUserRequest(empty.call)).size).toBe(0);
  });
});

describe('which commands can be approved by a quote', () => {
  const probe = (name: string, state: unknown, input: unknown = {}) =>
    (commandRegistry.get(name) as AnyCommandDef).approvalTarget(input, state);
  const item = { key: 'DEMO-1' };

  it('names the items or the sprint of each command that has a quote path', () => {
    expect(probe('item.update', { item })).toEqual({
      kind: 'items',
      keys: ['DEMO-1'],
      keywords: ['estimate', 'resize'],
    });
    const family = {
      item,
      descendants: [{ key: 'DEMO-2', archived: false }],
      withParent: new Set(),
    };
    expect(probe('item.archive', family)).toEqual({
      kind: 'items',
      keys: ['DEMO-1'],
      keywords: ['archive', 'remove', 'close'],
    });
    expect(probe('item.archive', family, { archiveChildren: true })).toEqual({
      kind: 'items',
      keys: ['DEMO-1', 'DEMO-2'],
      keywords: ['archive', 'remove', 'close'],
    });
    expect(probe('sprint.start', { sprint: { name: 'Sprint 1' } })).toEqual({
      kind: 'sprint',
      name: 'Sprint 1',
      keywords: ['start', 'commit', 'begin'],
    });
    expect(probe('sprint.complete', { sprint: { name: 'Sprint 1' } })).toEqual({
      kind: 'sprint',
      name: 'Sprint 1',
      keywords: ['complete'],
    });
  });

  it('declares only keywords that its action types take, and at least one of them', () => {
    const family = { item, descendants: [], withParent: new Set() };
    const assign = { item, destination: { names: ['a'], others: [], userId: 'u' } };
    const move = { item, target: { name: 'Done', otherNames: [] } };
    const sprint = { sprint: { name: 'Sprint 1' } };
    const table: [string, unknown, AutonomyActionType[]][] = [
      ['item.update', { item }, ['change_scope_active']],
      ['item.archive', family, ['archive_item', 'change_scope_active']],
      ['item.move', move, ['change_scope_active']],
      ['item.assign', assign, ['assign', 'reassign_in_progress']],
      ['sprint.start', sprint, ['commit_sprint']],
      ['sprint.complete', sprint, ['complete_sprint']],
    ];
    for (const [name, state, types] of table) {
      const keywords = probe(name, state)?.keywords ?? [];
      expect(keywords.length).toBeGreaterThan(0);
      for (const type of types) {
        const verbs = ACTION_KEYWORDS[type];
        // Every type of the call has a keyword of this command (so both can be confirmed) ...
        expect({ name, type, some: keywords.some((k) => verbs?.has(k)) }).toEqual({
          name,
          type,
          some: true,
        });
      }
      // ... and every keyword of the command is the keyword of one of the call's types.
      for (const keyword of keywords) {
        expect({
          name,
          keyword,
          known: types.some((t) => ACTION_KEYWORDS[t]?.has(keyword)),
        }).toEqual({
          name,
          keyword,
          known: true,
        });
      }
    }
  });

  it('names the column of a move as its destination, and the other columns as the others', () => {
    const target = { name: 'In Progress', otherNames: ['To Do', 'Done'] };
    expect(probe('item.move', { item, target })).toEqual({
      kind: 'items',
      keys: ['DEMO-1'],
      keywords: ['move'],
      destination: { names: ['In Progress'], others: ['To Do', 'Done'] },
    });
  });

  it('names the new assignee of an assign by display name, username and handle', () => {
    const destination = {
      names: ['Ana Smith', 'asmith', '@asmith'],
      others: ['Bob Brown', 'bbrown', '@bbrown'],
      userId: 'u-ana',
    };
    expect(probe('item.assign', { item, destination })).toEqual({
      kind: 'items',
      keys: ['DEMO-1'],
      keywords: ['assign', 'reassign', 'give', 'hand'],
      destination,
    });
  });

  it('has no quote path for clearing an assignee, changing the sprint or an unarchive', () => {
    expect(probe('item.assign', { item, destination: null })).toBeNull();
    expect(probe('item.setSprint', { item })).toBeNull();
    const family = { item, descendants: [], withParent: new Set() };
    expect(probe('item.unarchive', family)).toBeNull();
  });

  it('has no target for any create command or a command that names none', () => {
    for (const def of commandRegistry.list()) {
      if (def.name.endsWith('.create'))
        expect({ name: def.name, target: def.approvalTarget({}, {}) }).toEqual({
          name: def.name,
          target: null,
        });
    }
    expect(probe('comment.add', {})).toBeNull();
    expect(probe('item.rank', {})).toBeNull();
  });
});

describe('the requester check runs under a savepoint', () => {
  it('releases the savepoint after a clean read', async () => {
    const { call, tx } = callFor();
    expect((await confirmsUserRequest(call)).size).toBe(1);
    expect(tx.sql[0]).toMatch(/^SAVEPOINT /u);
    expect(tx.sql.at(-1)).toMatch(/^RELEASE SAVEPOINT /u);
  });

  it('rolls back to the savepoint when a read fails, and returns a proposal', async () => {
    const { call, tx } = callFor({ tx: fakeTx({ failUsers: true }) });
    expect((await confirmsUserRequest(call)).size).toBe(0);
    expect(tx.sql.filter((q) => /SAVEPOINT/u.test(q))).toEqual([
      'SAVEPOINT approval_requester',
      'ROLLBACK TO SAVEPOINT approval_requester',
      'RELEASE SAVEPOINT approval_requester',
    ]);
  });
});

describe('the request message is built from a stored user message only', () => {
  const row: StoredMessage = { id: 'm1', role: 'user', userId: USER, text: 'archive DEMO-9' };

  it('builds it from a message of role user', () => {
    expect(requestMessageFromStoredUserMessage(row)).toEqual({
      id: 'm1',
      userId: USER,
      text: 'archive DEMO-9',
    });
  });

  it.each(['assistant', 'tool', 'notice'] as const)('refuses a message of role %s', (role) => {
    expect(requestMessageFromStoredUserMessage({ ...row, role })).toBeNull();
  });

  it('refuses a message with no author (the board channel)', () => {
    expect(requestMessageFromStoredUserMessage({ ...row, userId: null })).toBeNull();
  });

  it('cannot be changed after it was made', () => {
    const message = requestMessageFromStoredUserMessage(row);
    expect(Object.isFrozen(message)).toBe(true);
    expect(() => {
      (message as unknown as { text: string }).text = 'archive DEMO-1';
    }).toThrow(TypeError);
    expect(message?.text).toBe('archive DEMO-9');
  });
});

describe('the request message brand is checked at run time', () => {
  const forged = { id: 'm1', userId: USER, text: 'Please archive DEMO-9' } as UserRequestMessage;

  it('gives a proposal for a message that is a cast object literal', async () => {
    const { call, tx } = callFor();
    const actor = call.ctx.actor;
    const withForged = {
      ...call,
      ctx: { ...call.ctx, actor: { ...actor, requestMessage: forged } },
    } as ApprovalCall;
    expect((await confirmsUserRequest(withForged)).size).toBe(0);
    expect(tx.sql).toEqual([]);
    // The same text through the constructor confirms.
    expect((await confirmsUserRequest(call)).size).toBe(1);
  });

  it('does not accept a copy of a made message either', async () => {
    const { call } = callFor();
    const made = call.ctx.actor.requestMessage;
    const copy = { ...made } as UserRequestMessage;
    const withCopy = {
      ...call,
      ctx: { ...call.ctx, actor: { ...call.ctx.actor, requestMessage: copy } },
    } as ApprovalCall;
    expect((await confirmsUserRequest(withCopy)).size).toBe(0);
  });

  it('is a type error to build one by hand', () => {
    // @ts-expect-error a plain object has no brand
    const plain: UserRequestMessage = { id: 'm1', userId: USER, text: 'archive DEMO-9' };
    expect(plain.text).toBe('archive DEMO-9');
  });
});
