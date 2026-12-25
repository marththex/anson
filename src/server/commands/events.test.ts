import { ANSON_USER_ID } from '../../shared/anson.js';
import {
  FOLLOW_UP_EVENT_TYPES,
  WRITES_FOLLOW_UPS,
  assertFollowUps,
  assertIdsAndCounts,
  assertWritten,
  eventActorFields,
} from './events.js';
import type { FollowUpEvents } from './types.js';
import { mintOnBehalfOf } from './on-behalf-of.js';
import type { Actor } from './types.js';

const anson = (over: Partial<Extract<Actor, { type: 'anson' }>> = {}): Actor => ({
  type: 'anson',
  runId: '50000000-0000-4000-8000-000000000001',
  trigger: { type: 'schedule', ref: 'job-9' },
  reason: 'Standup summary',
  ...over,
});

describe('eventActorFields (actor rules the schema does not enforce)', () => {
  it('always uses Anson’s user id for an Anson event, with trigger, run and reason', () => {
    expect(eventActorFields(anson())).toEqual({
      actorType: 'anson',
      actorId: ANSON_USER_ID,
      approvedBy: null,
      triggerType: 'schedule',
      triggerRef: 'job-9',
      reason: 'Standup summary',
      runId: '50000000-0000-4000-8000-000000000001',
    });
  });

  it('carries the approver on the approved path', () => {
    const fields = eventActorFields(anson(), mintOnBehalfOf('u1', 'p1'));
    expect(fields.approvedBy).toBe('u1');
    expect(fields.actorId).toBe(ANSON_USER_ID);
  });

  it('refuses an Anson event with an empty, blank, missing or long reason', () => {
    for (const reason of [undefined, '', '   ', 'x'.repeat(201)]) {
      expect(() => eventActorFields(anson({ reason }))).toThrow('reason');
    }
    expect(() => eventActorFields(anson({ reason: 'x'.repeat(200) }))).not.toThrow();
  });

  it('refuses an Anson event with no run id or trigger reference', () => {
    expect(() => eventActorFields(anson({ runId: '' }))).toThrow('run id');
    expect(() => eventActorFields(anson({ trigger: { type: 'event', ref: '' } }))).toThrow(
      'run id',
    );
  });

  it('never uses Anson’s id for a user, and gives a user no reason or run', () => {
    expect(() =>
      eventActorFields({ type: 'user', userId: ANSON_USER_ID, instanceRole: 'user' }),
    ).toThrow('Anson');
    expect(eventActorFields({ type: 'user', userId: 'u1', instanceRole: 'admin' })).toEqual({
      actorType: 'user',
      actorId: 'u1',
      approvedBy: null,
      triggerType: 'manual',
      triggerRef: null,
      reason: null,
      runId: null,
    });
    expect(() =>
      eventActorFields(
        { type: 'user', userId: 'u1', instanceRole: 'user' },
        mintOnBehalfOf('u2', 'p'),
      ),
    ).toThrow('onBehalfOf');
  });

  it('gives a system event no actor id', () => {
    expect(eventActorFields({ type: 'system', job: 'rank-rebalance' })).toEqual({
      actorType: 'system',
      actorId: null,
      approvedBy: null,
      triggerType: null,
      triggerRef: 'rank-rebalance',
      reason: null,
      runId: null,
    });
  });
});

describe('assertIdsAndCounts (retro events hold ids and counts only)', () => {
  it('accepts ids, counts, booleans, null, enum-like codes and nesting', () => {
    expect(() =>
      assertIdsAndCounts({
        extra: {
          retroId: '50000000-0000-4000-8000-000000000001',
          column: 'went_well',
          count: 3,
          archived: false,
          none: null,
          ids: ['50000000-0000-4000-8000-000000000002'],
        },
      }),
    ).not.toThrow();
  });

  it('rejects free text anywhere in the payload', () => {
    for (const text of ['Bob was late', 'a'.repeat(33), 'Went_well', 'x-y', '']) {
      expect(() => assertIdsAndCounts({ extra: { text } })).toThrow('free text');
      expect(() => assertIdsAndCounts({ before: [{ deep: { text } }] })).toThrow('free text');
    }
  });
});

describe('assertWritten (events a command inserted itself)', () => {
  const written = (boardId: string) => ({
    id: 1,
    type: 'item.archived',
    entityType: 'item',
    entityId: null,
    itemId: null,
    boardId,
  });

  it('accepts none, from any command, and some from undo.run on its own board', () => {
    expect(() => assertWritten('item.update', 'b1', [])).not.toThrow();
    expect(() => assertWritten('undo.run', 'b1', [written('b1')])).not.toThrow();
  });

  it('throws for any other command, however well formed', () => {
    for (const name of ['item.update', 'undo.event', 'proposal.accept', 'board.create']) {
      expect(() => assertWritten(name, 'b1', [written('b1')])).toThrow(/may not return written/);
    }
  });

  it('throws when an event is of another board, or the command has no board', () => {
    expect(() => assertWritten('undo.run', 'b1', [written('b1'), written('b2')])).toThrow(
      /does not belong/,
    );
    expect(() => assertWritten('undo.run', null, [written('b1')])).toThrow(/does not belong/);
  });
});

describe('assertFollowUps (events a decision announces)', () => {
  const anson = {
    type: 'anson' as const,
    runId: 'r1',
    trigger: { type: 'request' as const, ref: 'm' },
    reason: 'Because',
  };
  const board = (id = 'b1', extra: Record<string, unknown> = {}) => ({
    entityType: 'board' as const,
    entityId: id,
    type: 'board.autonomyLevelSet',
    undoable: false,
    payload: { after: { level: 'auto' }, extra: { viaWarmup: true, ...extra } },
  });
  const followUp = (over: Partial<FollowUpEvents> = {}): FollowUpEvents => ({
    actor: anson,
    events: [board()],
    ...over,
  });

  it('accepts a board event of this board from Anson or the system, only from proposal.accept', () => {
    expect([...WRITES_FOLLOW_UPS]).toEqual(['proposal.accept']);
    expect(() => assertFollowUps('proposal.accept', 'b1', followUp())).not.toThrow();
    expect(() =>
      assertFollowUps('proposal.accept', 'b1', followUp({ actor: { type: 'system', job: 'x' } })),
    ).not.toThrow();
    expect(() => assertFollowUps('item.update', 'b1', { actor: anson, events: [] })).not.toThrow();
  });

  it('refuses any other command, however harmless the events', () => {
    for (const name of ['proposal.reject', 'item.update', 'undo.run', 'suggestion.decide']) {
      expect(() => assertFollowUps(name, 'b1', followUp())).toThrow(/may not return follow-up/);
    }
  });

  it('allows only the autonomy-level event, and never an undoable one', () => {
    expect([...FOLLOW_UP_EVENT_TYPES]).toEqual(['board.autonomyLevelSet']);
    for (const type of ['board.memberRemoved', 'board.updated', 'board.autonomyModeSet']) {
      expect(() =>
        assertFollowUps('proposal.accept', 'b1', followUp({ events: [{ ...board(), type }] })),
      ).toThrow(/not an allowed follow-up/);
    }
    expect(() =>
      assertFollowUps(
        'proposal.accept',
        'b1',
        followUp({ events: [{ ...board(), undoable: true }] }),
      ),
    ).toThrow(/not an allowed follow-up/);
  });

  it('refuses a user actor, another board, a non-board event and free text', () => {
    const user = { type: 'user' as const, userId: 'u', instanceRole: 'user' as const };
    expect(() => assertFollowUps('proposal.accept', 'b1', followUp({ actor: user }))).toThrow(
      /Anson or the system/,
    );
    expect(() =>
      assertFollowUps('proposal.accept', 'b1', followUp({ events: [board('b2')] })),
    ).toThrow(/board event of this board/);
    expect(() =>
      assertFollowUps('proposal.accept', 'b1', {
        actor: anson,
        events: [{ ...board(), entityType: 'item' as const }],
      }),
    ).toThrow(/board event of this board/);
    expect(() =>
      assertFollowUps('proposal.accept', 'b1', {
        actor: anson,
        events: [{ ...board(), boardId: 'b2' }],
      }),
    ).toThrow(/another board/);
    expect(() =>
      assertFollowUps('proposal.accept', 'b1', {
        actor: anson,
        events: [board('b1', { note: 'Some free text here' })],
      }),
    ).toThrow(/free text/);
  });
});
