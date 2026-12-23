import { itemArchive, itemUnarchive } from './item-archive.js';
import { itemMove, itemRank, itemSetSprint } from './item-moves.js';
import type { ItemRecord } from './items.js';
import { itemLink, itemUnlink } from './links.js';
import { doneAtSql, itemMovedPayload, itemSnap } from './snap.js';

const ID = '00000000-0000-4000-8000-000000000001';
const OTHER = '00000000-0000-4000-8000-000000000002';

const item = (over: Partial<ItemRecord> = {}): ItemRecord => ({
  id: ID,
  type: 'story',
  key: 'ANS-1',
  title: 'T',
  description: '',
  criteria: [],
  points: 3,
  priority: 'medium',
  assigneeId: null,
  labels: [],
  sprintId: null,
  parentId: null,
  columnId: ID,
  rank: 'V',
  blockedReason: null,
  archived: false,
  version: 1,
  group: 'todo',
  sprintState: null,
  ...over,
});

describe('action types of the item move commands (design 4.3)', () => {
  const move = (over: Partial<ItemRecord>, to: 'todo' | 'in_progress' | 'parking_lot' | 'done') =>
    itemMove.actionTypes(
      { itemId: ID, expectedVersion: 1, columnId: OTHER },
      { item: item(over), anchor: null, target: { id: OTHER, group: to, wipLimit: null } },
    );

  it('item.move is move_item, plus change_scope_active across Parking Lot in the active sprint', () => {
    expect(move({}, 'in_progress')).toEqual(['move_item']);
    expect(move({ group: 'in_progress', sprintState: 'active' }, 'done')).toEqual(['move_item']);
    expect(move({ sprintState: 'active' }, 'parking_lot')).toEqual([
      'move_item',
      'change_scope_active',
    ]);
    expect(move({ group: 'parking_lot', sprintState: 'active' }, 'todo')).toEqual([
      'move_item',
      'change_scope_active',
    ]);
    expect(move({ group: 'parking_lot', sprintState: 'active' }, 'parking_lot')).toEqual([
      'move_item',
    ]);
    expect(move({ sprintState: 'planned' }, 'parking_lot')).toEqual(['move_item']);
    expect(move({ sprintState: null }, 'parking_lot')).toEqual(['move_item']);
  });

  it('item.rank is rank_item', () => {
    expect(itemRank.actionTypes({}, {})).toEqual(['rank_item']);
  });

  it('item.setSprint is plan_sprint, or change_scope_active when either sprint is active', () => {
    const set = (current: string | null, target: string | null) =>
      itemSetSprint.actionTypes(
        { itemId: ID, expectedVersion: 1, sprintId: target === null ? null : OTHER },
        {
          item: item({ sprintState: current }),
          sprint: target === null ? null : { id: OTHER, state: target },
        },
      );
    expect(set(null, 'planned')).toEqual(['plan_sprint']);
    expect(set('planned', null)).toEqual(['plan_sprint']);
    expect(set('planned', 'planned')).toEqual(['plan_sprint']);
    expect(set(null, 'active')).toEqual(['change_scope_active']);
    expect(set('active', null)).toEqual(['change_scope_active']);
    expect(set('active', 'planned')).toEqual(['change_scope_active']);
    expect(set('planned', 'active')).toEqual(['change_scope_active']);
  });

  const archiveState = (parent: Partial<ItemRecord>, child: Partial<ItemRecord>) => ({
    item: item(parent),
    descendants: [item({ id: OTHER, ...child })],
    withParent: new Set([OTHER]),
  });

  it('item.archive is archive_item, plus change_scope_active for the active sprint', () => {
    const input = { itemId: ID, expectedVersion: 1 };
    expect(itemArchive.actionTypes(input, archiveState({}, {}))).toEqual(['archive_item']);
    expect(itemArchive.actionTypes(input, archiveState({ sprintState: 'planned' }, {}))).toEqual([
      'archive_item',
    ]);
    expect(itemArchive.actionTypes(input, archiveState({ sprintState: 'active' }, {}))).toEqual([
      'archive_item',
      'change_scope_active',
    ]);
    // A child in the active sprint counts only when the children are archived too.
    const childActive = archiveState({}, { sprintState: 'active' });
    expect(itemArchive.actionTypes(input, childActive)).toEqual(['archive_item']);
    expect(itemArchive.actionTypes({ ...input, archiveChildren: true }, childActive)).toEqual([
      'archive_item',
      'change_scope_active',
    ]);
    // An archived child is not archived again.
    expect(
      itemArchive.actionTypes(
        { ...input, archiveChildren: true },
        archiveState({}, { sprintState: 'active', archived: true }),
      ),
    ).toEqual(['archive_item']);
  });

  it('item.unarchive is edit_fields, plus change_scope_active for the active sprint', () => {
    const input = { itemId: ID, expectedVersion: 1 };
    expect(itemUnarchive.actionTypes(input, archiveState({ archived: true }, {}))).toEqual([
      'edit_fields',
    ]);
    expect(
      itemUnarchive.actionTypes(input, archiveState({ archived: true, sprintState: 'active' }, {})),
    ).toEqual(['edit_fields', 'change_scope_active']);
    expect(
      itemUnarchive.actionTypes(
        { ...input, archiveChildren: true },
        archiveState({ archived: true }, { archived: true, sprintState: 'active' }),
      ),
    ).toEqual(['edit_fields', 'change_scope_active']);
  });

  it('item.link and item.unlink are link_items', () => {
    expect(itemLink.actionTypes({}, undefined)).toEqual(['link_items']);
    expect(itemUnlink.actionTypes({}, undefined)).toEqual(['link_items']);
  });
});

describe('itemMovedPayload and doneAtSql', () => {
  const base = {
    fromColumnId: ID,
    to: { columnId: OTHER, group: 'done' as const },
    item: { points: '5.0', sprintId: null, archived: false },
  };

  it('builds before, after and the snapshot of the target column', () => {
    expect(itemMovedPayload(base)).toEqual({
      before: { columnId: ID },
      after: { columnId: OTHER },
      snap: itemSnap({
        group: 'done',
        points: 5,
        sprintId: null,
        archived: false,
        columnId: OTHER,
      }),
    });
  });

  it('adds the rank only when the move changed it, and extra only when given', () => {
    const payload = itemMovedPayload({
      ...base,
      rank: {
        before: 'a',
        after: 'b',
        beforeAnchor: { afterItemId: ID },
        afterAnchor: { beforeItemId: OTHER },
      },
      extra: { viaColumnArchive: true },
    });
    expect(payload.before).toEqual({ columnId: ID, rank: 'a', afterItemId: ID });
    expect(payload.after).toEqual({ columnId: OTHER, rank: 'b', beforeItemId: OTHER });
    expect(payload.extra).toEqual({ viaColumnArchive: true });
    expect(itemMovedPayload(base)).not.toHaveProperty('extra');
  });

  it('names the parameters in the done_at expression', () => {
    expect(doneAtSql('$4', '$5')).toBe(
      "CASE $5::text WHEN 'set' THEN $4::timestamptz WHEN 'clear' THEN NULL ELSE done_at END",
    );
  });
});
