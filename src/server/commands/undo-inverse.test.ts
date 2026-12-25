import { ANSON_USER_ID } from '../../shared/anson.js';
import { commandError } from '../../shared/errors.js';
import { maySetBackComment } from './undo-commands.js';
import {
  ITEM_UPDATE_FIELDS,
  SPRINT_UPDATE_FIELDS,
  anchorOf,
  asUndoConflict,
  movePieces,
  plainReason,
  restorableFields,
  restoredExactly,
  sameAnchor,
  sameValue,
  usersOf,
} from './undo-inverse.js';

describe('sameValue', () => {
  it('compares scalars, lists and objects regardless of key order', () => {
    expect(sameValue('a', 'a')).toBe(true);
    expect(sameValue('a', 'b')).toBe(false);
    expect(sameValue(null, null)).toBe(true);
    expect(sameValue(null, 0)).toBe(false);
    expect(sameValue(['x', 'y'], ['x', 'y'])).toBe(true);
    expect(sameValue(['x', 'y'], ['y', 'x'])).toBe(false);
    // A criteria list as jsonb returns it and as an event payload holds it.
    expect(
      sameValue([{ id: '1', text: 't', done: false }], [{ done: false, text: 't', id: '1' }]),
    ).toBe(true);
    expect(
      sameValue([{ id: '1', text: 't', done: false }], [{ id: '1', text: 't', done: true }]),
    ).toBe(false);
  });
});

describe('restorableFields', () => {
  const current = {
    title: 'C',
    points: 5,
    labels: ['a'],
    criteria: [{ id: '1', text: 'x', done: true }],
  };

  it('restores the fields that still hold the value the event set', () => {
    const out = restorableFields(
      ['title', 'points', 'labels', 'criteria'] as const,
      { title: 'A', points: 3, labels: [], criteria: [{ id: '1', text: 'x', done: false }] },
      { title: 'C', points: 5, labels: ['a'], criteria: [{ id: '1', text: 'x', done: true }] },
      current,
    );
    expect(out.skipped).toEqual([]);
    expect(out.changes).toEqual({
      title: 'A',
      points: 3,
      labels: [],
      criteria: [{ id: '1', text: 'x', done: false }],
    });
  });

  it('skips and lists the fields that changed again, and ignores fields the event did not touch', () => {
    const out = restorableFields(
      ['title', 'points', 'labels'] as const,
      { title: 'A', points: 3 },
      { title: 'B', points: 5 },
      current,
    );
    expect(out.changes).toEqual({ points: 3 });
    expect(out.skipped).toEqual(['title']);
  });

  it('restores a value of null (a cleared field)', () => {
    const out = restorableFields(
      ['points'] as const,
      { points: null },
      { points: 5 },
      { points: 5 },
    );
    expect(out.changes).toEqual({ points: null });
  });

  it('knows the item and sprint fields in the order of the update events', () => {
    expect(ITEM_UPDATE_FIELDS).toEqual([
      'title',
      'description',
      'criteria',
      'points',
      'priority',
      'labels',
      'parentId',
      'blockedReason',
    ]);
    expect(SPRINT_UPDATE_FIELDS).toEqual(['name', 'goal', 'startDate', 'endDate', 'notes']);
  });
});

describe('anchors', () => {
  it('reads the neighbour of a payload, after before before', () => {
    expect(anchorOf({ afterItemId: 'a', rank: 'x' })).toEqual({ afterItemId: 'a' });
    expect(anchorOf({ beforeItemId: 'b' })).toEqual({ beforeItemId: 'b' });
    expect(anchorOf({ afterItemId: 'a', beforeItemId: 'b' })).toEqual({ afterItemId: 'a' });
    expect(anchorOf({ rank: 'x' })).toBeNull();
    expect(anchorOf({ afterItemId: 3 })).toBeNull();
  });

  it('compares places by neighbour and kind', () => {
    expect(sameAnchor({ afterItemId: 'a' }, { afterItemId: 'a' })).toBe(true);
    expect(sameAnchor({ afterItemId: 'a' }, { afterItemId: 'b' })).toBe(false);
    expect(sameAnchor({ beforeItemId: 'a' }, { beforeItemId: 'a' })).toBe(true);
    expect(sameAnchor({ afterItemId: 'a' }, { beforeItemId: 'a' })).toBe(false);
    expect(sameAnchor({ beforeItemId: 'a' }, { afterItemId: 'a' })).toBe(false);
    expect(sameAnchor(null, { afterItemId: 'a' })).toBe(false);
    expect(sameAnchor({ afterItemId: 'a' }, null)).toBe(false);
  });
});

describe('restoredExactly', () => {
  const unarchived = (id: string) => ({ type: 'item.unarchived', entityId: id });

  it('accepts the root and exactly the children that were promised, in any order', () => {
    const events = [unarchived('root'), unarchived('k2'), unarchived('k1')];
    expect(restoredExactly(new Set(['k1', 'k2']), events, 'root')).toBe(true);
    expect(restoredExactly(new Set(), [unarchived('root')], 'root')).toBe(true);
  });

  it('refuses an item the cascade did not archive', () => {
    const events = [unarchived('root'), unarchived('k1'), unarchived('stranger')];
    expect(restoredExactly(new Set(['k1']), events, 'root')).toBe(false);
  });

  it('refuses a child that was promised and not restored', () => {
    expect(
      restoredExactly(new Set(['k1', 'k2']), [unarchived('root'), unarchived('k1')], 'root'),
    ).toBe(false);
    expect(restoredExactly(new Set(['k1']), [unarchived('root')], 'root')).toBe(false);
  });

  it('counts only item.unarchived events of an item', () => {
    const events = [
      unarchived('root'),
      { type: 'item.updated', entityId: 'k1' },
      { type: 'item.unarchived', entityId: null },
    ];
    expect(restoredExactly(new Set(), events, 'root')).toBe(true);
    expect(restoredExactly(new Set(['k1']), events, 'root')).toBe(false);
  });
});

describe('movePieces', () => {
  it('restores the column and the place when both are as the move left them', () => {
    expect(movePieces({ columnUnchanged: true, hadRank: true, rankUnchanged: true })).toEqual({
      column: true,
      rank: true,
      skipped: [],
    });
  });

  it('restores only the column of a move that changed no place', () => {
    expect(movePieces({ columnUnchanged: true, hadRank: false, rankUnchanged: false })).toEqual({
      column: true,
      rank: false,
      skipped: [],
    });
  });

  it('skips and lists the part that changed again', () => {
    expect(movePieces({ columnUnchanged: true, hadRank: true, rankUnchanged: false })).toEqual({
      column: true,
      rank: false,
      skipped: ['rank'],
    });
    expect(movePieces({ columnUnchanged: false, hadRank: true, rankUnchanged: true })).toEqual({
      column: false,
      rank: true,
      skipped: ['columnId'],
    });
  });

  it('has nothing to restore when neither part is as the move left it', () => {
    expect(movePieces({ columnUnchanged: false, hadRank: true, rankUnchanged: false })).toBeNull();
    expect(movePieces({ columnUnchanged: false, hadRank: false, rankUnchanged: false })).toBeNull();
  });
});

describe('refusals of a replayed command', () => {
  it('turns the rule refusals into an undo conflict with a plain reason', () => {
    for (const code of [
      'validation_failed',
      'invalid_parent',
      'invalid_state',
      'not_found',
      'invalid_link',
      'version_conflict',
      'key_taken',
    ] as const) {
      expect(asUndoConflict(commandError(code, 'Because.'))).toEqual({
        code: 'undo_conflict',
        message: 'Because.',
      });
    }
  });

  it('uses the field messages when there are some, and drops the details of the refusal', () => {
    const e = commandError('validation_failed', 'Invalid input.', {
      fields: [
        { path: 'assigneeId', message: 'must be an active member of this board' },
        { path: 'x', message: 'is odd' },
      ],
      current: { secret: 1 },
    });
    expect(plainReason(e)).toBe('assigneeId must be an active member of this board; x is odd');
    expect(asUndoConflict(e)).toEqual({
      code: 'undo_conflict',
      message: 'assigneeId must be an active member of this board; x is odd',
    });
  });

  it('leaves other errors alone, so a bug stays internal and a role problem stays forbidden', () => {
    for (const code of ['internal', 'forbidden', 'paused', 'undo_conflict'] as const) {
      const e = commandError(code, 'x');
      expect(asUndoConflict(e)).toBe(e);
    }
  });
});

describe('usersOf', () => {
  it('names the earlier assignee of an item.assigned event, so the pipeline locks it', () => {
    expect(usersOf({ type: 'item.assigned', before: { assigneeId: 'u1' } })).toEqual(['u1']);
    expect(usersOf({ type: 'item.assigned', before: { assigneeId: null } })).toEqual([]);
    expect(usersOf({ type: 'item.updated', before: { assigneeId: 'u1' } })).toEqual([]);
  });
});

describe('maySetBackComment', () => {
  const ansonId = ANSON_USER_ID;
  it('allows the author, an Owner, and any member when Anson wrote the comment', () => {
    expect(maySetBackComment({ actorId: 'u1', isOwner: false, authorId: 'u1' })).toBe(true);
    expect(maySetBackComment({ actorId: 'u2', isOwner: true, authorId: 'u1' })).toBe(true);
    expect(maySetBackComment({ actorId: 'u2', isOwner: false, authorId: ansonId })).toBe(true);
    expect(maySetBackComment({ actorId: 'u2', isOwner: false, authorId: 'u1' })).toBe(false);
    expect(maySetBackComment({ actorId: null, isOwner: false, authorId: 'u1' })).toBe(false);
  });
});
