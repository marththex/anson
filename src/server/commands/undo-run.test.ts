import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import { nothingToUndo, settleRun, sortRunEvents, splitCovered } from './undo-run.js';
import type { EventAttempt } from './undo-run.js';
import type { UndoneEvent } from './undo.js';
import type { RunEventRef, StoredEvent } from './undo-inverse.js';

const done = (eventId: number, skippedFields: string[] = []): EventAttempt => ({
  eventId,
  result: ok<UndoneEvent>({ eventId, runs: [], skippedFields, covers: new Map() }),
});
const failed = (
  eventId: number,
  code: 'undo_conflict' | 'forbidden',
  message = 'no',
): EventAttempt => ({
  eventId,
  result: err(commandError(code, message)),
});
const ref = (
  id: number,
  undoable: boolean,
  undone = false,
  type = 'item.updated',
): RunEventRef => ({
  id,
  type,
  undoable,
  undone,
});

describe('sortRunEvents', () => {
  it('keeps undoable events that are still live and reports the rest with their reason', () => {
    const sorted = sortRunEvents([
      ref(9, true),
      ref(8, false, false, 'proposal.created'),
      ref(7, true, true),
      ref(6, true),
    ]);
    expect(sorted.pending).toEqual([9, 6]);
    expect(sorted.skippedEvents).toEqual([
      { eventId: 8, type: 'proposal.created', reason: 'not_undoable' },
      { eventId: 7, type: 'item.updated', reason: 'already_undone' },
    ]);
  });

  it('says that an event which is neither undoable nor undone is not undoable, even if undone', () => {
    expect(sortRunEvents([ref(1, false, true)]).skippedEvents).toEqual([
      { eventId: 1, type: 'item.updated', reason: 'not_undoable' },
    ]);
  });
});

describe('nothingToUndo', () => {
  it('names the three reasons plainly', () => {
    expect(nothingToUndo([])).toMatch(/no changes by Anson were found/);
    expect(nothingToUndo([ref(1, true, true)])).toMatch(/undone already/);
    expect(nothingToUndo([ref(1, false)])).toMatch(/none of the changes of this run can be undone/);
    for (const refs of [[], [ref(1, true, true)], [ref(1, false)]]) {
      expect(nothingToUndo(refs)).toMatch(/nothing/i);
    }
  });
});

describe('settleRun', () => {
  it('is ok with every reversal, in order, when nothing conflicts', () => {
    const settled = settleRun([done(3), done(2, ['title'])]);
    expect(settled.ok && settled.value.map((d) => d.eventId)).toEqual([3, 2]);
  });

  it('lists every conflicting event and applies nothing', () => {
    const settled = settleRun([
      done(3),
      failed(2, 'undo_conflict', 'gone'),
      failed(1, 'undo_conflict', 'moved'),
    ]);
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.error.code).toBe('undo_conflict');
    expect(settled.error.fields).toEqual([
      { path: 'events.2', message: 'gone' },
      { path: 'events.1', message: 'moved' },
    ]);
    expect(settled.error.message).toBe('2 of 3 changes cannot be undone, so nothing was undone.');
  });

  it('returns a refusal on role as it is, never as a conflict, even after a conflict', () => {
    const settled = settleRun([failed(3, 'undo_conflict'), failed(2, 'forbidden', 'Needs owner')]);
    expect(settled.ok).toBe(false);
    if (settled.ok) return;
    expect(settled.error.code).toBe('forbidden');
    expect(settled.error.message).toBe('Needs owner');
  });
});

const stored = (id: number, over: Partial<StoredEvent> = {}): StoredEvent => ({
  id,
  type: 'item.archived',
  entityType: 'item',
  entityId: `item-${id}`,
  itemId: `item-${id}`,
  sprintId: null,
  entityVersion: 2,
  undoable: true,
  commandId: 'cmd-1',
  runId: 'run-1',
  before: {},
  after: {},
  snap: {},
  extra: {},
  ...over,
});

describe('splitCovered', () => {
  const root = stored(5, { entityId: 'epic', extra: { childCount: 2 } });
  const kid = (id: number, over: Partial<StoredEvent> = {}) =>
    stored(id, { extra: { viaParentId: 'epic' }, ...over });

  it('leaves the children of a cascade root to the root, and keeps everything else', () => {
    const other = stored(9, { commandId: 'cmd-2' });
    const split = splitCovered([other, kid(7), kid(6), root]);
    expect(split.own.map((e) => e.id)).toEqual([9, 5]);
    expect(split.covered).toEqual([
      { eventId: 7, type: 'item.archived', reason: 'via_parent' },
      { eventId: 6, type: 'item.archived', reason: 'via_parent' },
    ]);
  });

  it('keeps a child whose root is not in the list, or is of another command or type', () => {
    expect(splitCovered([kid(7)]).covered).toEqual([]);
    expect(splitCovered([kid(7, { commandId: 'cmd-2' }), root]).covered).toEqual([]);
    expect(splitCovered([kid(7, { type: 'item.unarchived' }), root]).covered).toEqual([]);
    expect(splitCovered([kid(7), stored(5, { entityId: 'epic' })]).covered).toEqual([]);
  });
});
