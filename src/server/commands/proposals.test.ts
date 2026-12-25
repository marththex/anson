import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import {
  PROPOSAL_BATCH_MAX,
  PROPOSAL_EDITS_MAX_BYTES,
  PROPOSAL_REJECT_REASON_MAX,
  proposalAcceptBatchInput,
  proposalAcceptInput,
  proposalCreateInput,
  proposalRejectBatchInput,
  proposalRejectInput,
} from '../../shared/commands/proposals';
import { fieldDiffs, plainPreview, sameValue } from './field-diff';
import { isOnBehalfOf, mintOnBehalfOf } from './on-behalf-of';
import {
  changeKeysOf,
  changeValuesOf,
  chooseFields,
  keepOnly,
  planFields,
  touchedFields,
  withEdits,
} from './proposal-conflicts';
import type { ProposalConflict } from './proposal-conflicts';
import { previewsOverlap } from './proposal-store';
import { summarize } from './proposals';
import { commandRegistry } from './registry';
import type { ChangeKeys, FieldDiff } from './types';

const ID = '10000000-0000-4000-8000-000000000001';
const ID2 = '10000000-0000-4000-8000-000000000002';

const UPDATE_KEYS: ChangeKeys = { container: 'changes', fixed: ['itemId', 'expectedVersion'] };
const FLAT_KEYS: ChangeKeys = { fixed: ['itemId', 'expectedVersion'] };
const update = {
  itemId: ID,
  expectedVersion: 3,
  changes: { title: 'T', points: 5, priority: 'high' },
};
const diff = (field: string): FieldDiff => ({ field, from: null, to: 1 });

describe('the approval brand', () => {
  it('is true only for a value made by mintOnBehalfOf', () => {
    const real = mintOnBehalfOf(ID, ID2);
    expect(real).toEqual({ approvedBy: ID, proposalId: ID2 });
    expect(isOnBehalfOf(real)).toBe(true);
    expect(Object.isFrozen(real)).toBe(true);
    // A cast literal, a copy and non-objects are not approvals.
    expect(isOnBehalfOf({ approvedBy: ID, proposalId: ID2 })).toBe(false);
    expect(isOnBehalfOf({ ...real })).toBe(false);
    expect(isOnBehalfOf(Object.create(real))).toBe(false);
    for (const v of [null, undefined, 'x', 1, [], true]) expect(isOnBehalfOf(v)).toBe(false);
  });

  it('cannot be tampered with after it was made', () => {
    const real = mintOnBehalfOf(ID, ID2);
    expect(() => {
      (real as { approvedBy: string }).approvedBy = 'someone else';
    }).toThrow(TypeError);
    expect(real.approvedBy).toBe(ID);
  });
});

describe('who may construct an approval (source scan)', () => {
  const ROOT = process.cwd();
  const files: string[] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(path.join(ROOT, dir))) {
      const rel = `${dir}/${entry}`;
      if (statSync(path.join(ROOT, rel)).isDirectory()) walk(rel);
      else if (/\.tsx?$/.test(entry) && !/\.test\.tsx?$/.test(entry)) files.push(rel);
    }
  };
  walk('src');
  const text = (file: string): string =>
    readFileSync(path.join(ROOT, file), 'utf8')
      .replace(/\/\*[\s\S]*?\*\//g, ' ')
      .replace(/(^|[^:'"`])\/\/.*$/gm, '$1');

  it('scans the sources', () => {
    expect(files.length).toBeGreaterThan(100);
    expect(files).toContain('src/server/commands/proposals.ts');
  });

  it('calls mintOnBehalfOf in proposals.ts only', () => {
    const users = files.filter((f) => /\bmintOnBehalfOf\b/.test(text(f))).sort();
    expect(users).toEqual([
      'src/server/commands/on-behalf-of.ts',
      'src/server/commands/proposals.ts',
    ]);
  });

  it('never casts to OnBehalfOf', () => {
    const casts = files.filter((f) =>
      /\bas\s+(?:unknown\s+as\s+)?OnBehalfOf\b|<\s*OnBehalfOf\s*>\s*[({\w]|\bsatisfies\s+OnBehalfOf\b/.test(
        text(f),
      ),
    );
    // The constructor itself brands its frozen literal.
    expect(casts).toEqual(['src/server/commands/on-behalf-of.ts']);
  });

  it('puts an onBehalfOf value into a context in proposals.ts only', () => {
    // Property declarations (`onBehalfOf?: OnBehalfOf`) and reads are fine; an assignment of a
    // value (`onBehalfOf,` or `onBehalfOf: x`) builds a context that skips the autonomy check.
    const assigners = files.filter((f) =>
      /(?:^|[\s{,])onBehalfOf\s*(?::\s*(?!OnBehalfOf\b)[^\s;]|,|\})/m.test(text(f)),
    );
    expect(assigners.filter((f) => f !== 'src/server/commands/proposals.ts')).toEqual([]);
  });
});

describe('every command Anson may call can be proposed', () => {
  const ansonCommands = commandRegistry.list().filter((d) => d.ansonAllowed);

  it('declares a preview and action types', () => {
    expect(ansonCommands.length).toBeGreaterThan(15);
    for (const def of ansonCommands) {
      expect([def.name, def.declaresPreview]).toEqual([def.name, true]);
    }
  });

  it('names change keys that exist in its schema', () => {
    for (const def of ansonCommands) {
      if (def.changeKeys === null) continue;
      const shape = (def.input as unknown as { shape?: Record<string, unknown> }).shape ?? {};
      const top = Object.keys(shape);
      for (const fixed of def.changeKeys.fixed)
        expect([def.name, fixed, top]).toEqual([def.name, fixed, expect.arrayContaining([fixed])]);
      if (def.changeKeys.container !== undefined) {
        expect([def.name, top.includes(def.changeKeys.container)]).toEqual([def.name, true]);
      }
    }
  });

  it('is not proposable by the system unless it is marked so', () => {
    expect(commandRegistry.list().filter((d) => d.proposable)).toEqual([]);
  });
});

describe('summarize', () => {
  const target = { itemId: ID, itemKey: 'ANS-7', version: 2 };
  it('names the verb, the item and the fields', () => {
    expect(summarize('item.update', {}, target, [diff('title'), diff('points')])).toBe(
      'Edit ANS-7: title, points',
    );
    expect(summarize('item.archive', {}, target, [diff('archived')])).toBe(
      'Archive ANS-7: archived',
    );
    expect(summarize('sprint.start', {}, null, [diff('state')])).toBe('Start a sprint: state');
  });

  it('describes a draft by its type and title, and an unknown command by its name', () => {
    expect(summarize('item.create', { type: 'task', title: 'Write docs' }, null, [])).toBe(
      'Create task: Write docs',
    );
    expect(summarize('item.create', { title: 5 }, null, [])).toBe('Create item: ');
    expect(summarize('some.command', {}, null, [])).toBe('some.command');
  });

  it('stays within 1000 characters', () => {
    expect(
      summarize('item.create', { type: 'task', title: 'x'.repeat(3000) }, null, []),
    ).toHaveLength(1000);
    const many = Array.from({ length: 400 }, (_, i) => diff(`field${i}`));
    expect(summarize('item.update', {}, target, many).length).toBeLessThanOrEqual(1000);
  });
});

describe('field diffs', () => {
  it('compares values deeply, ignoring key order', () => {
    expect(sameValue({ a: 1, b: [1, { c: 2 }] }, { b: [1, { c: 2 }], a: 1 })).toBe(true);
    expect(sameValue([1, 2], [1, 2, 3])).toBe(false);
    expect(sameValue([1], { 0: 1 })).toBe(false);
    expect(sameValue({ a: 1 }, { a: 1, b: undefined })).toBe(false);
    expect(sameValue({ a: 1 }, { b: 1 })).toBe(false);
    expect(sameValue(null, {})).toBe(false);
    expect(sameValue(1, '1')).toBe(false);
  });

  it('drops the lines that do not change anything', () => {
    expect(
      fieldDiffs([
        ['title', 'a', 'b'],
        ['points', 3, 3],
        ['labels', ['x'], ['x']],
        ['priority', 'low', 'high'],
      ]),
    ).toEqual([
      { field: 'title', from: 'a', to: 'b' },
      { field: 'priority', from: 'low', to: 'high' },
    ]);
  });

  it('previews every key but the version when a command declares nothing', () => {
    expect(plainPreview({ expectedVersion: 2, name: 'x', n: 1 })).toEqual([
      { field: 'name', from: null, to: 'x' },
      { field: 'n', from: null, to: 1 },
    ]);
    expect(plainPreview(null)).toEqual([]);
    expect(plainPreview([1])).toEqual([]);
  });
});

describe('change keys', () => {
  it('reads them from the changes object or from the flat input', () => {
    expect(changeKeysOf(UPDATE_KEYS, update)).toEqual(['title', 'points', 'priority']);
    expect(changeKeysOf(UPDATE_KEYS, { itemId: ID })).toEqual([]);
    expect(changeKeysOf(FLAT_KEYS, { itemId: ID, expectedVersion: 1, columnId: 'c' })).toEqual([
      'columnId',
    ]);
    expect(changeKeysOf(null, update)).toEqual([]);
  });

  it('applies edits to the keys the proposal has, and to no others', () => {
    const edited = withEdits(UPDATE_KEYS, update, { title: 'Mine' });
    expect(edited).toEqual({
      ok: true,
      value: { ...update, changes: { title: 'Mine', points: 5, priority: 'high' } },
    });
    expect(update.changes.title).toBe('T');
    const flat = withEdits(
      FLAT_KEYS,
      { itemId: ID, expectedVersion: 1, columnId: 'c' },
      { columnId: 'd' },
    );
    expect(flat).toEqual({ ok: true, value: { itemId: ID, expectedVersion: 1, columnId: 'd' } });
    expect(withEdits(UPDATE_KEYS, update, { labels: ['x'] })).toMatchObject({
      ok: false,
      error: { code: 'validation_failed', fields: [{ path: 'edits.labels' }] },
    });
    expect(withEdits(UPDATE_KEYS, update, { itemId: ID2 })).toMatchObject({ ok: false });
    expect(withEdits(null, update, { title: 'x' })).toMatchObject({
      ok: false,
      error: { fields: [{ path: 'edits' }] },
    });
    for (const none of [undefined, {}]) {
      expect(withEdits(null, update, none)).toEqual({ ok: true, value: update });
    }
  });

  it('chooses all keys, or the named ones, and takes an atomic command whole', () => {
    const preview = [diff('title'), diff('points')];
    expect(chooseFields(UPDATE_KEYS, update, preview, undefined)).toEqual({
      ok: true,
      value: new Set(['title', 'points', 'priority']),
    });
    expect(chooseFields(UPDATE_KEYS, update, preview, ['points'])).toEqual({
      ok: true,
      value: new Set(['points']),
    });
    expect(chooseFields(UPDATE_KEYS, update, preview, ['points', 'nope', 'zip'])).toMatchObject({
      ok: false,
      error: { fields: [{ path: 'fields.1' }, { path: 'fields.2' }] },
    });
    // Atomic: all preview fields, in any order, or an error.
    expect(chooseFields(null, {}, preview, ['points', 'title'])).toEqual({
      ok: true,
      value: new Set(['title', 'points']),
    });
    expect(chooseFields(null, {}, preview, undefined)).toEqual({
      ok: true,
      value: new Set(['title', 'points']),
    });
    expect(chooseFields(null, {}, preview, ['title'])).toMatchObject({
      ok: false,
      error: { fields: [{ path: 'fields' }] },
    });
  });

  it('keeps only the chosen keys, and the fixed ones', () => {
    expect(keepOnly(UPDATE_KEYS, update, new Set(['points']))).toEqual({
      itemId: ID,
      expectedVersion: 3,
      changes: { points: 5 },
    });
    expect(keepOnly(UPDATE_KEYS, { itemId: ID }, new Set(['points']))).toEqual({
      itemId: ID,
      changes: {},
    });
    expect(
      keepOnly(
        FLAT_KEYS,
        { itemId: ID, expectedVersion: 1, columnId: 'c', position: 'p' },
        new Set(['columnId']),
      ),
    ).toEqual({ itemId: ID, expectedVersion: 1, columnId: 'c' });
    expect(keepOnly(null, update, new Set())).toEqual(update);
    expect(keepOnly(null, update, new Set())).not.toBe(update);
  });
});

describe('planFields', () => {
  const conflict = (...fields: string[]): ProposalConflict => ({
    baseVersion: 1,
    currentVersion: 2,
    fields: fields.map((field) => ({
      field,
      proposed: 1,
      current: 2,
      changedBy: { type: 'user', id: ID, name: 'A', approvedBy: null },
      changedAt: '2026-01-01T00:00:00.000Z',
      eventId: 1,
    })),
  });
  const all = new Set(['title', 'points', 'priority']);

  it('applies everything when nothing changed or there is no conflict', () => {
    expect(planFields(UPDATE_KEYS, all, null, false)).toEqual({
      apply: ['title', 'points', 'priority'],
      dropped: [],
    });
    expect(planFields(UPDATE_KEYS, all, conflict(), false).dropped).toEqual([]);
  });

  it('drops the fields that changed, unless the person overwrites', () => {
    expect(planFields(UPDATE_KEYS, all, conflict('points', 'unrelated'), false)).toEqual({
      apply: ['title', 'priority'],
      dropped: ['points'],
    });
    expect(planFields(UPDATE_KEYS, all, conflict('points'), true)).toEqual({
      apply: ['title', 'points', 'priority'],
      dropped: [],
    });
  });

  it('applies an atomic command whole or not at all', () => {
    expect(
      planFields(null, new Set(['columnId', 'position']), conflict('columnId'), false),
    ).toEqual({
      apply: [],
      dropped: ['columnId', 'position'],
    });
    expect(planFields(null, new Set(['columnId']), conflict('columnId'), true)).toEqual({
      apply: ['columnId'],
      dropped: [],
    });
  });
});

describe('which fields an event touched', () => {
  it('reads the keys of before and after', () => {
    expect(
      touchedFields('item.updated', { before: { title: 'a' }, after: { title: 'b', points: 1 } }),
    ).toEqual(['title', 'points']);
    expect(touchedFields('item.moved', { after: { columnId: 'c', rank: 'r' } })).toEqual([
      'columnId',
      'rank',
    ]);
  });

  it('names the toggled criterion and the links, and nothing for a creation or no payload', () => {
    expect(touchedFields('item.criterionToggled', {})).toEqual(['criteria']);
    expect(touchedFields('item.linked', {})).toEqual(['links']);
    expect(touchedFields('item.unlinked', null)).toEqual(['links']);
    expect(touchedFields('item.created', { after: { title: 'x' } })).toEqual([]);
    expect(touchedFields('item.updated', null)).toEqual([]);
    expect(touchedFields('item.updated', 'text')).toEqual([]);
    expect(touchedFields('item.updated', { before: 3, after: [1] })).toEqual([]);
  });
});

describe('the shared input schemas', () => {
  it('limits the rejection reason to 300 characters', () => {
    expect(
      proposalRejectInput.safeParse({
        proposalId: ID,
        reason: 'x'.repeat(PROPOSAL_REJECT_REASON_MAX),
      }).success,
    ).toBe(true);
    expect(
      proposalRejectInput.safeParse({
        proposalId: ID,
        reason: 'x'.repeat(PROPOSAL_REJECT_REASON_MAX + 1),
      }).success,
    ).toBe(false);
    expect(proposalRejectInput.safeParse({ proposalId: ID }).success).toBe(true);
    expect(proposalRejectInput.safeParse({ proposalId: ID, extra: 1 }).success).toBe(false);
    expect(proposalRejectInput.safeParse({ proposalId: 'nope' }).success).toBe(false);
  });

  it('bounds the accept options', () => {
    const ok = (v: unknown): boolean => proposalAcceptInput.safeParse(v).success;
    expect(ok({ proposalId: ID })).toBe(true);
    expect(ok({ proposalId: ID, fields: ['title'], edits: { title: 'x' }, overwrite: true })).toBe(
      true,
    );
    expect(ok({ proposalId: ID, fields: [] })).toBe(false);
    expect(ok({ proposalId: ID, fields: Array.from({ length: 31 }, (_, i) => `f${i}`) })).toBe(
      false,
    );
    expect(ok({ proposalId: ID, fields: ['bad key'] })).toBe(false);
    expect(ok({ proposalId: ID, edits: { 'bad key': 1 } })).toBe(false);
    expect(ok({ proposalId: ID, overwrite: 'yes' })).toBe(false);
    expect(ok({ proposalId: ID, edits: { title: 'x'.repeat(PROPOSAL_EDITS_MAX_BYTES) } })).toBe(
      false,
    );
    expect(
      ok({ proposalId: ID, edits: { title: 'é'.repeat(PROPOSAL_EDITS_MAX_BYTES / 2 - 10) } }),
    ).toBe(true);
    expect(ok({ proposalId: ID, edits: { title: 'é'.repeat(PROPOSAL_EDITS_MAX_BYTES / 2) } })).toBe(
      false,
    );
  });

  it('bounds the batches to 1 to 50 distinct ids', () => {
    const ids = (n: number): string[] =>
      Array.from({ length: n }, (_, i) => `10000000-0000-4000-8000-${String(i).padStart(12, '0')}`);
    for (const schema of [proposalAcceptBatchInput, proposalRejectBatchInput]) {
      expect(schema.safeParse({ proposalIds: ids(1) }).success).toBe(true);
      expect(schema.safeParse({ proposalIds: ids(PROPOSAL_BATCH_MAX) }).success).toBe(true);
      expect(schema.safeParse({ proposalIds: ids(PROPOSAL_BATCH_MAX + 1) }).success).toBe(false);
      expect(schema.safeParse({ proposalIds: [] }).success).toBe(false);
      expect(schema.safeParse({ proposalIds: [ID, ID] }).success).toBe(false);
      expect(schema.safeParse({}).success).toBe(false);
    }
    expect(proposalAcceptBatchInput.safeParse({ proposalIds: [ID], reason: 'no' }).success).toBe(
      false,
    );
    expect(
      proposalRejectBatchInput.safeParse({ proposalIds: [ID], reason: 'x'.repeat(301) }).success,
    ).toBe(false);
  });

  it('needs a command name, a summary and a reason for proposal.create', () => {
    const base = { commandName: 'test.proposable', input: {}, summary: 'Do it', reason: 'Because' };
    expect(proposalCreateInput.safeParse(base).success).toBe(true);
    expect(proposalCreateInput.safeParse({ ...base, commandName: 'bad name' }).success).toBe(false);
    expect(proposalCreateInput.safeParse({ ...base, summary: '' }).success).toBe(false);
    expect(proposalCreateInput.safeParse({ ...base, input: 'x' }).success).toBe(false);
  });
});

describe('key groups', () => {
  const MOVE: ChangeKeys = {
    fixed: ['itemId', 'expectedVersion'],
    groups: [{ name: 'column and position', keys: ['columnId', 'position'], required: true }],
  };
  const DATES: ChangeKeys = {
    fixed: ['sprintId'],
    groups: [{ name: 'dates', keys: ['startDate', 'endDate'] }],
  };
  const move = { itemId: ID, expectedVersion: 1, columnId: 'c', position: { afterItemId: ID2 } };
  const conflictOn = (...fields: string[]): ProposalConflict => ({
    baseVersion: 1,
    currentVersion: 2,
    fields: fields.map((field) => ({
      field,
      proposed: 1,
      current: 2,
      changedBy: { type: 'user', id: ID, name: 'A', approvedBy: null },
      changedAt: '2026-01-01T00:00:00.000Z',
      eventId: 1,
    })),
  });

  it('names the values of the change keys', () => {
    expect(changeValuesOf(UPDATE_KEYS, update)).toEqual(update.changes);
    expect(changeValuesOf(MOVE, move)).toEqual({ columnId: 'c', position: { afterItemId: ID2 } });
    expect(changeValuesOf(null, move)).toEqual({});
    expect(changeValuesOf(UPDATE_KEYS, { itemId: ID })).toEqual({});
  });

  it('refuses fields that split a group or leave out a required one', () => {
    const pick = (fields: string[]) => chooseFields(MOVE, move, [], fields);
    expect(pick(['columnId', 'position'])).toEqual({
      ok: true,
      value: new Set(['columnId', 'position']),
    });
    for (const fields of [['columnId'], ['position']]) {
      expect(pick(fields)).toMatchObject({
        ok: false,
        error: {
          fields: [
            {
              path: 'fields',
              message: 'column and position (columnId, position) can only be accepted together',
            },
          ],
        },
      });
    }
    // A required group has to be named at all; an optional one may be left out.
    const other = { itemId: ID, expectedVersion: 1, columnId: 'c', note: 'n' };
    const spec: ChangeKeys = { ...MOVE, fixed: [...MOVE.fixed] };
    expect(chooseFields(spec, other, [], ['note'])).toMatchObject({
      ok: false,
      error: {
        fields: [{ path: 'fields', message: 'must include column and position (columnId)' }],
      },
    });
    const dates = { sprintId: ID, name: 'n', startDate: 'a', endDate: 'b' };
    expect(chooseFields(DATES, dates, [], ['name'])).toEqual({
      ok: true,
      value: new Set(['name']),
    });
    expect(chooseFields(DATES, dates, [], ['startDate'])).toMatchObject({ ok: false });
    // Keys the input does not have are not part of the group.
    const noPosition = { itemId: ID, expectedVersion: 1, columnId: 'c' };
    expect(chooseFields(MOVE, noPosition, [], ['columnId'])).toEqual({
      ok: true,
      value: new Set(['columnId']),
    });
  });

  it('drops a group whole, and everything when a required one changed', () => {
    expect(
      planFields(MOVE, new Set(['columnId', 'position']), conflictOn('position'), false),
    ).toEqual({
      apply: [],
      dropped: ['columnId', 'position'],
    });
    expect(
      planFields(MOVE, new Set(['columnId', 'position']), conflictOn('position'), true),
    ).toEqual({
      apply: ['columnId', 'position'],
      dropped: [],
    });
    const keep = new Set(['name', 'startDate', 'endDate']);
    expect(planFields(DATES, keep, conflictOn('endDate'), false)).toEqual({
      apply: ['name'],
      dropped: ['startDate', 'endDate'],
    });
    expect(planFields(DATES, keep, conflictOn('name'), false)).toEqual({
      apply: ['startDate', 'endDate'],
      dropped: ['name'],
    });
  });

  it('is declared consistently with the schema of every command that has change keys', () => {
    const optional = (schema: unknown): boolean =>
      (schema as { safeParse(v: unknown): { success: boolean } }).safeParse(undefined).success;
    const withKeys = commandRegistry.list().filter((d) => d.changeKeys !== null);
    expect(withKeys.length).toBeGreaterThan(10);
    for (const def of withKeys) {
      const keys = def.changeKeys as ChangeKeys;
      const top = (def.input as unknown as { shape: Record<string, unknown> }).shape;
      const shape =
        keys.container === 'changes'
          ? (top[keys.container] as { shape: Record<string, unknown> }).shape
          : top;
      const names = Object.keys(shape).filter(
        (k) => keys.container === 'changes' || !keys.fixed.includes(k),
      );
      const grouped = new Set((keys.groups ?? []).flatMap((g) => g.keys));
      // Every group key is a key of the schema.
      for (const k of grouped) expect([def.name, k, k in shape]).toEqual([def.name, k, true]);
      // Every key the command cannot run without is in a required group.
      const required = new Set(
        (keys.groups ?? []).filter((g) => g.required).flatMap((g) => g.keys),
      );
      for (const k of names.filter((n) => !optional(shape[n]))) {
        expect([def.name, k, required.has(k)]).toEqual([def.name, k, true]);
      }
    }
  });
});

describe('overlapping previews', () => {
  it('overlap on a field, unless each names another part of it', () => {
    const line = (field: string, target?: string): FieldDiff => ({
      field,
      from: 1,
      to: 2,
      ...(target === undefined ? {} : { target }),
    });
    expect(previewsOverlap([line('title')], [line('title'), line('points')])).toBe(true);
    expect(previewsOverlap([line('title')], [line('points')])).toBe(false);
    expect(previewsOverlap([], [line('title')])).toBe(false);
    expect(previewsOverlap([line('criteria', 'a')], [line('criteria', 'b')])).toBe(false);
    expect(previewsOverlap([line('criteria', 'a')], [line('criteria', 'a')])).toBe(true);
    expect(previewsOverlap([line('criteria', 'a')], [line('criteria')])).toBe(true);
  });
});

describe('which commands an overwrite may let skip their version check', () => {
  const shapeOf = (def: { input: unknown }): Record<string, unknown> =>
    (def.input as { shape: Record<string, unknown> }).shape;

  it('is a short list of sprint and comment commands, none of them on an item', () => {
    const skipping = commandRegistry.list().filter((d) => d.overwriteSkipsVersion);
    expect(skipping.map((d) => d.name).sort()).toEqual([
      'comment.edit',
      'sprint.complete',
      'sprint.start',
      'sprint.update',
    ]);
    for (const def of skipping)
      expect([def.name, 'itemId' in shapeOf(def)]).toEqual([def.name, false]);
  });

  it('is not set on any command that names an item, so an item is always checked at its current version', () => {
    const onItems = commandRegistry
      .list()
      .filter(
        (d) => d.scope === 'board' && 'itemId' in shapeOf(d) && 'expectedVersion' in shapeOf(d),
      );
    expect(onItems.length).toBeGreaterThan(5);
    for (const def of onItems)
      expect([def.name, def.overwriteSkipsVersion]).toEqual([def.name, false]);
  });
});
