import { auditRows, mergeRuns, versionConflict } from './apply.js';
import type { NewAudit } from '../audit/audit.js';
import type { InsertedEvent } from './events.js';
import type { CommandRun, NewEvent } from './types.js';

describe('versionConflict', () => {
  it('passes when there is nothing to check or every version matches', () => {
    expect(versionConflict(null).ok).toBe(true);
    expect(versionConflict({ expected: 2, actual: 2, current: {} }).ok).toBe(true);
    expect(
      versionConflict([
        { expected: 1, actual: 1, current: 'a' },
        { expected: 4, actual: 4, current: 'b' },
      ]).ok,
    ).toBe(true);
  });

  it('reports the current values of the first stale check among several', () => {
    const res = versionConflict([
      { expected: 1, actual: 1, current: 'fresh' },
      { expected: 3, actual: 5, current: { version: 5 } },
      { expected: 1, actual: 9, current: 'later' },
    ]);
    expect(res).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: { version: 5 } },
    });
  });

  it('reports a single stale check', () => {
    expect(versionConflict({ expected: 1, actual: 2, current: 'x' })).toMatchObject({
      ok: false,
      error: { code: 'version_conflict', current: 'x' },
    });
  });
});

describe('mergeRuns', () => {
  const event = (type: string): NewEvent => ({ entityType: 'item', type, undoable: true });
  const audit = (n: number): NewAudit => ({
    action: 'board.archived',
    details: { boardId: `00000000-0000-4000-8000-00000000000${n}` },
  });

  it('concatenates events, notifications and control messages in order, keeping the parent value', () => {
    const merged = mergeRuns('parent', [
      { value: 1, events: [event('a'), event('b')], notifications: [{ retroId: 'r1' }] },
      { value: 2, events: [], control: [{ userId: 'u1' }] },
      { value: 3, events: [event('c')], notifications: [{ retroId: 'r2' }] },
    ]);
    expect(merged.value).toBe('parent');
    expect(merged.events.map((e) => e.type)).toEqual(['a', 'b', 'c']);
    expect(merged.notifications).toEqual([{ retroId: 'r1' }, { retroId: 'r2' }]);
    expect(merged.control).toEqual([{ userId: 'u1' }]);
    expect(merged.audit).toBeUndefined();
  });

  it('omits what no child produced', () => {
    const merged = mergeRuns(null, [{ value: 1, events: [] }]);
    expect(merged).toEqual({ value: null, events: [] });
    expect(mergeRuns(null, [])).toEqual({ value: null, events: [] });
  });

  it('keeps one audit row as it is and several as a list', () => {
    const one = mergeRuns(null, [
      { value: 1, events: [], audit: audit(1) },
      { value: 2, events: [] },
    ]);
    expect(one.audit).toEqual(audit(1));
    expect(auditRows(one)).toEqual([audit(1)]);

    const many = mergeRuns(null, [
      { value: 1, events: [], audit: audit(1) },
      { value: 2, events: [], audit: [audit(2), audit(3)] },
    ]);
    expect(auditRows(many)).toEqual([audit(1), audit(2), audit(3)]);
    expect(auditRows({})).toEqual([]);
  });

  it('refuses a child run that carries written events, which would be lost or inserted twice', () => {
    const written: InsertedEvent[] = [
      {
        id: 5,
        type: 'item.updated',
        entityType: 'item',
        entityId: null,
        itemId: null,
        boardId: 'b1',
      },
    ];
    expect(() => mergeRuns(null, [{ value: 1, events: [event('a')], written }])).toThrow(
      /written events/,
    );
    // An empty list is nothing to lose.
    expect(mergeRuns(null, [{ value: 1, events: [event('a')], written: [] }]).events).toHaveLength(
      1,
    );
  });

  it('rewrites every child event with mapEvent, leaving the inputs alone', () => {
    const child: CommandRun<null> = { value: null, events: [event('a'), event('b')] };
    const merged = mergeRuns(null, [child], (e) => ({ ...e, undoOf: 7 }));
    expect(merged.events.map((e) => e.undoOf)).toEqual([7, 7]);
    expect(child.events.every((e) => e.undoOf === undefined)).toBe(true);
  });
});
