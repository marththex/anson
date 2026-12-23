import type { ItemCreateInput, ItemUpdateInput } from '../../shared/commands/items.js';
import { itemAssign, itemCreate, itemToggleCriterion, itemUpdate } from './items.js';
import type { ItemRecord } from './items.js';
import { itemSnap } from './snap.js';

const ID = '00000000-0000-4000-8000-000000000001';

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

const types = (def: typeof itemUpdate, input: unknown, state: unknown) =>
  def.actionTypes(input, state);

describe('action types of the item commands (design 4.3)', () => {
  const create = (type: ItemCreateInput['type'], sprint: string | null) =>
    types(
      itemCreate,
      { type, title: 'x' },
      { column: { id: ID, group: 'todo' }, sprint: sprint && { id: ID, state: sprint } },
    );

  it('item.create: draft_story or create_task, plus change_scope_active for an active sprint', () => {
    for (const type of ['epic', 'story', 'bug', 'spike'] as const) {
      expect(create(type, null)).toEqual(['draft_story']);
    }
    expect(create('task', null)).toEqual(['create_task']);
    expect(create('task', 'planned')).toEqual(['create_task']);
    expect(create('story', 'active')).toEqual(['draft_story', 'change_scope_active']);
  });

  const update = (changes: ItemUpdateInput['changes'], over: Partial<ItemRecord> = {}) =>
    types(
      itemUpdate,
      { itemId: ID, expectedVersion: 1, changes },
      { item: item(over), parent: null },
    );

  it('item.update: edit_text for text, edit_fields for the rest, scope for points in an active sprint', () => {
    expect(update({ title: 'x' })).toEqual(['edit_text']);
    expect(update({ description: 'x', criteria: [] })).toEqual(['edit_text']);
    expect(update({ priority: 'low' })).toEqual(['edit_fields']);
    expect(update({ title: 'x', labels: [] })).toEqual(['edit_text', 'edit_fields']);
    expect(update({ blockedReason: null })).toEqual(['edit_fields']);
    expect(update({ points: 5 }, { sprintState: 'planned' })).toEqual(['edit_fields']);
    expect(update({ points: 5 }, { sprintState: 'active' })).toEqual([
      'edit_fields',
      'change_scope_active',
    ]);
    expect(update({ points: 3 }, { sprintState: 'active' })).toEqual(['edit_fields']);
    expect(update({ priority: 'low' }, { sprintState: 'active' })).toEqual(['edit_fields']);
  });

  it('item.toggleCriterion is edit_fields', () => {
    expect(types(itemToggleCriterion, {}, { item: item(), parent: null })).toEqual(['edit_fields']);
  });

  it('item.assign is reassign_in_progress when an assignee is set in progress or review', () => {
    const assign = (over: Partial<ItemRecord>) =>
      types(
        itemAssign,
        { itemId: ID, expectedVersion: 1, assigneeId: null },
        { item: item(over), parent: null },
      );
    expect(assign({})).toEqual(['assign']);
    expect(assign({ group: 'in_progress' })).toEqual(['assign']);
    expect(assign({ assigneeId: ID, group: 'todo' })).toEqual(['assign']);
    expect(assign({ assigneeId: ID, group: 'in_progress' })).toEqual(['reassign_in_progress']);
    expect(assign({ assigneeId: ID, group: 'review' })).toEqual(['reassign_in_progress']);
    expect(assign({ assigneeId: ID, group: 'done' })).toEqual(['assign']);
  });
});

describe('itemSnap', () => {
  it('builds the metric snapshot and reads points given as text', () => {
    expect(
      itemSnap({ group: 'done', points: '2.5', sprintId: ID, archived: false, columnId: ID }),
    ).toEqual({ group: 'done', points: 2.5, sprintId: ID, archived: false, columnId: ID });
    expect(
      itemSnap({ group: null, points: null, sprintId: null, archived: true, columnId: null }),
    ).toEqual({ group: null, points: null, sprintId: null, archived: true, columnId: null });
  });
});
