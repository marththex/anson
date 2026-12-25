import {
  AUTONOMY_ACTION_TYPES,
  AUTONOMY_MODES,
  AUTOPILOT_PRESET,
  SUPERVISED_PRESET,
  autonomyPreset,
  isLevelAllowed,
} from '../../shared/autonomy.js';
import type { AutonomyActionType, AutonomyLevel, AutonomyMode } from '../../shared/autonomy.js';
import {
  ansonPauseInput,
  autonomySetLevelInput,
  autonomySetModeInput,
  budgetSetInput,
} from '../../shared/commands/autonomy.js';
import { resolveAutonomy } from './autonomy.js';
import type { AutonomyBoard, AutonomyDecision, AutonomySettings } from './autonomy.js';
import type { Actor } from './types.js';
import { mintOnBehalfOf } from './on-behalf-of.js';

const ID = '3f2a9c1e-7b4d-4e8a-9c55-1d6e0a7b2c10';

const user: Actor = { type: 'user', userId: ID, instanceRole: 'user' };
const admin: Actor = { type: 'user', userId: ID, instanceRole: 'admin' };
const system: Actor = { type: 'system', job: 'housekeeping' };
const anson = (type: 'request' | 'schedule' | 'event' = 'request'): Actor => ({
  type: 'anson',
  runId: ID,
  trigger: { type, ref: 'x' },
  reason: 'because',
});
const approvedBy = mintOnBehalfOf(ID, ID);

const board = (over: Partial<AutonomyBoard> = {}): AutonomyBoard => ({
  autonomyMode: 'autopilot',
  ansonPaused: false,
  draftingWarmup: false,
  ...over,
});

/** A matrix with every type `auto`, then the given cells. */
const matrix = (cells: AutonomySettings): AutonomySettings => ({
  ...Object.fromEntries(AUTONOMY_ACTION_TYPES.map((t) => [t, 'auto'])),
  remember: 'ask',
  ...cells,
});

const NO_QUOTE: ReadonlySet<AutonomyActionType> = new Set();

const apply: AutonomyDecision = { outcome: 'apply' };
const propose = (
  decidingActionType: AutonomyActionType,
  cause: 'level' | 'warmup' = 'level',
): AutonomyDecision => ({ outcome: 'propose', decidingActionType, cause });
const paused: AutonomyDecision = { outcome: 'block', code: 'paused' };
const blocked = (actionType: AutonomyActionType | null): AutonomyDecision => ({
  outcome: 'block',
  code: 'autonomy_blocked',
  actionType,
});

describe('presets (design 8.1)', () => {
  // The table of 8.1, row by row: [action type, Autopilot, Supervised].
  const TABLE: ReadonlyArray<[AutonomyActionType, AutonomyLevel, AutonomyLevel]> = [
    ['draft_story', 'ask', 'ask'],
    ['create_task', 'auto', 'ask'],
    ['edit_text', 'auto', 'ask'],
    ['edit_fields', 'auto', 'ask'],
    ['assign', 'auto', 'ask'],
    ['reassign_in_progress', 'ask', 'ask'],
    ['move_item', 'auto', 'ask'],
    ['rank_item', 'auto', 'ask'],
    ['comment', 'auto', 'ask'],
    ['link_items', 'auto', 'ask'],
    ['plan_sprint', 'auto', 'ask'],
    ['commit_sprint', 'ask', 'ask'],
    ['change_scope_active', 'ask', 'ask'],
    ['complete_sprint', 'auto', 'ask'],
    ['archive_item', 'ask', 'ask'],
    ['retro_manage', 'auto', 'ask'],
    ['update_style_guide', 'ask', 'ask'],
    ['pin_chart', 'auto', 'auto'],
    ['create_report', 'auto', 'auto'],
    ['remember', 'ask', 'ask'],
  ];

  it('has one row per action type, in the order of the table', () => {
    expect(TABLE.map(([t]) => t)).toEqual([...AUTONOMY_ACTION_TYPES]);
  });

  it.each(TABLE)('%s: Autopilot %s, Supervised %s', (type, autopilot, supervised) => {
    expect(AUTOPILOT_PRESET[type]).toBe(autopilot);
    expect(SUPERVISED_PRESET[type]).toBe(supervised);
  });

  it('makes Autopilot draft_story auto only once warm-up is done', () => {
    expect(autonomyPreset('autopilot', { warmupDone: false }).draft_story).toBe('ask');
    expect(autonomyPreset('autopilot', { warmupDone: true })).toEqual({
      ...AUTOPILOT_PRESET,
      draft_story: 'auto',
    });
    for (const warmupDone of [true, false]) {
      expect(autonomyPreset('supervised', { warmupDone })).toEqual(SUPERVISED_PRESET);
    }
  });

  it('never sets remember to auto in any preset', () => {
    for (const mode of AUTONOMY_MODES) {
      for (const warmupDone of [true, false]) {
        expect(autonomyPreset(mode, { warmupDone }).remember).not.toBe('auto');
      }
    }
  });

  it('accepts every level except auto for remember', () => {
    for (const type of AUTONOMY_ACTION_TYPES) {
      expect(isLevelAllowed(type, 'ask')).toBe(true);
      expect(isLevelAllowed(type, 'never')).toBe(true);
      expect(isLevelAllowed(type, 'auto')).toBe(type !== 'remember');
    }
  });
});

describe('resolveAutonomy rule 1: people and approved calls apply', () => {
  const hostile = board({ ansonPaused: true, autonomyMode: 'supervised', draftingWarmup: true });
  const nothingAllowed = Object.fromEntries(AUTONOMY_ACTION_TYPES.map((t) => [t, 'never']));
  it.each([
    ['a user', user, undefined],
    ['an Admin', admin, undefined],
    ['the system', system, undefined],
    ['Anson with onBehalfOf', anson(), approvedBy],
    ['Anson on a schedule with onBehalfOf', anson('schedule'), approvedBy],
  ] as const)(
    '%s applies even when paused, Supervised and every type is never',
    (_n, actor, on) => {
      expect(
        resolveAutonomy({
          actor,
          onBehalfOf: on,
          board: hostile,
          settings: nothingAllowed,
          actionTypes: ['archive_item', 'draft_story', 'remember'],
          approvedTypes: NO_QUOTE,
        }),
      ).toEqual(apply);
    },
  );
});

describe('resolveAutonomy rule 2: pause blocks Anson', () => {
  it.each(['request', 'schedule', 'event'] as const)('blocks a %s run with paused', (trigger) => {
    expect(
      resolveAutonomy({
        actor: anson(trigger),
        board: board({ ansonPaused: true }),
        settings: matrix({}),
        actionTypes: ['comment'],
        approvedTypes: new Set<AutonomyActionType>(['comment']),
      }),
    ).toEqual(paused);
  });

  it('reports paused before never, and for a command with no action types', () => {
    const input = {
      actor: anson(),
      board: board({ ansonPaused: true }),
      settings: matrix({ archive_item: 'never' }),
      approvedTypes: NO_QUOTE,
    };
    expect(resolveAutonomy({ ...input, actionTypes: ['archive_item'] })).toEqual(paused);
    expect(resolveAutonomy({ ...input, actionTypes: [] })).toEqual(paused);
  });
});

describe('resolveAutonomy rules 3 to 6 for Anson', () => {
  interface Case {
    name: string;
    mode: AutonomyMode;
    warmup?: boolean;
    settings: AutonomySettings;
    types: AutonomyActionType[];
    trigger?: 'request' | 'schedule' | 'event';
    /** Every type of the command was confirmed by an approved quote. */
    approval?: boolean;
    /** Only these types were confirmed (when `approval` is not set). */
    approved?: AutonomyActionType[];
    expected: AutonomyDecision;
  }
  const cases: Case[] = [
    // Rule 5: auto applies, whatever the mode, trigger or approval.
    {
      name: 'auto applies in Autopilot',
      mode: 'autopilot',
      settings: matrix({ comment: 'auto' }),
      types: ['comment'],
      expected: apply,
    },
    {
      name: 'auto applies in Supervised (a custom cell)',
      mode: 'supervised',
      settings: matrix({ comment: 'auto' }),
      types: ['comment'],
      expected: apply,
    },
    {
      name: 'no action types fail closed for Anson in Supervised',
      mode: 'supervised',
      settings: matrix({}),
      types: [],
      expected: blocked(null),
    },
    {
      name: 'no action types fail closed for Anson in Autopilot, even with a quote',
      mode: 'autopilot',
      settings: matrix({}),
      types: [],
      approval: true,
      expected: blocked(null),
    },
    // Rule 4: never blocks with no proposal, with or without approval.
    {
      name: 'never blocks',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'never' }),
      types: ['archive_item'],
      expected: blocked('archive_item'),
    },
    {
      name: 'never blocks even with an approved quote',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'never' }),
      types: ['archive_item'],
      approval: true,
      expected: blocked('archive_item'),
    },
    {
      name: 'never blocks in Supervised',
      mode: 'supervised',
      settings: matrix({ comment: 'never' }),
      types: ['comment'],
      expected: blocked('comment'),
    },
    {
      name: 'never blocks a scheduled run',
      mode: 'autopilot',
      settings: matrix({ comment: 'never' }),
      types: ['comment'],
      trigger: 'schedule',
      expected: blocked('comment'),
    },
    // Rule 3: the strictest level wins.
    {
      name: 'ask beats auto',
      mode: 'autopilot',
      settings: matrix({ edit_text: 'auto', archive_item: 'ask' }),
      types: ['edit_text', 'archive_item'],
      expected: propose('archive_item'),
    },
    {
      name: 'ask beats auto whichever order the types come in',
      mode: 'autopilot',
      settings: matrix({ edit_text: 'auto', archive_item: 'ask' }),
      types: ['archive_item', 'edit_text'],
      expected: propose('archive_item'),
    },
    {
      name: 'never beats ask and auto',
      mode: 'autopilot',
      settings: matrix({ edit_text: 'auto', archive_item: 'ask', comment: 'never' }),
      types: ['archive_item', 'edit_text', 'comment'],
      expected: blocked('comment'),
    },
    {
      name: 'never beats ask when the ask comes last',
      mode: 'autopilot',
      settings: matrix({ comment: 'never', archive_item: 'ask' }),
      types: ['comment', 'archive_item'],
      expected: blocked('comment'),
    },
    {
      name: 'the first of two asks is the deciding type',
      mode: 'autopilot',
      settings: matrix({ commit_sprint: 'ask', archive_item: 'ask' }),
      types: ['commit_sprint', 'archive_item'],
      expected: propose('commit_sprint'),
    },
    // Rule 6: ask.
    {
      name: 'ask proposes with no approved quote',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      expected: propose('archive_item'),
    },
    {
      name: 'ask applies in Autopilot on a request with an approved quote',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      approval: true,
      expected: apply,
    },
    {
      name: 'ask proposes on a scheduled run even with an approved quote',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      trigger: 'schedule',
      approval: true,
      expected: propose('archive_item'),
    },
    {
      name: 'ask proposes on an event-triggered run even with an approved quote',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      trigger: 'event',
      approval: true,
      expected: propose('archive_item'),
    },
    {
      name: 'ask always proposes in Supervised, even with an approved quote',
      mode: 'supervised',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      approval: true,
      expected: propose('archive_item'),
    },
    {
      name: 'a missing row reads as ask',
      mode: 'autopilot',
      settings: {},
      types: ['move_item'],
      expected: propose('move_item'),
    },
    {
      name: 'a missing row applies in Autopilot with an approved quote',
      mode: 'autopilot',
      settings: {},
      types: ['move_item'],
      approval: true,
      expected: apply,
    },
    {
      name: 'a quote that confirms every asking type of a multi-type command applies',
      mode: 'autopilot',
      settings: matrix({ edit_fields: 'ask', change_scope_active: 'ask' }),
      types: ['edit_fields', 'change_scope_active'],
      approval: true,
      expected: apply,
    },
    // Warm-up.
    {
      name: 'draft_story auto during warm-up is ask',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'auto' }),
      types: ['draft_story'],
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'draft_story auto after warm-up applies',
      mode: 'autopilot',
      warmup: false,
      settings: matrix({ draft_story: 'auto' }),
      types: ['draft_story'],
      expected: apply,
    },
    {
      name: 'a warm-up ask applies with an approved quote in Autopilot',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'auto' }),
      types: ['draft_story'],
      approval: true,
      expected: apply,
    },
    {
      name: 'a warm-up ask is a proposal in Supervised',
      mode: 'supervised',
      warmup: true,
      settings: matrix({ draft_story: 'auto' }),
      types: ['draft_story'],
      approval: true,
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'draft_story never stays never during warm-up',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'never' }),
      types: ['draft_story'],
      expected: blocked('draft_story'),
    },
    {
      name: 'warm-up does not touch other action types',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ create_task: 'auto' }),
      types: ['create_task'],
      expected: apply,
    },
    {
      name: 'warm-up joins the strictest rule: ask from another type decides',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'auto', change_scope_active: 'ask' }),
      types: ['draft_story', 'change_scope_active'],
      expected: propose('draft_story', 'warmup'),
    },
    // Per-type approval (design 7.6 checks each action type).
    {
      name: 'a quote for one asking type does not approve a second asking type',
      mode: 'autopilot',
      settings: matrix({ commit_sprint: 'ask', change_scope_active: 'ask' }),
      types: ['commit_sprint', 'change_scope_active'],
      approved: ['commit_sprint'],
      expected: propose('commit_sprint'),
    },
    {
      name: 'a quote for the other asking type does not approve the first either',
      mode: 'autopilot',
      settings: matrix({ commit_sprint: 'ask', change_scope_active: 'ask' }),
      types: ['commit_sprint', 'change_scope_active'],
      approved: ['change_scope_active'],
      expected: propose('commit_sprint'),
    },
    {
      name: 'every asking type approved applies',
      mode: 'autopilot',
      settings: matrix({ commit_sprint: 'ask', change_scope_active: 'ask' }),
      types: ['commit_sprint', 'change_scope_active'],
      approved: ['change_scope_active', 'commit_sprint'],
      expected: apply,
    },
    {
      name: 'an auto type needs no approval beside an approved ask',
      mode: 'autopilot',
      settings: matrix({ edit_text: 'auto', archive_item: 'ask' }),
      types: ['edit_text', 'archive_item'],
      approved: ['archive_item'],
      expected: apply,
    },
    {
      name: 'approving only the auto type of a mixed command still proposes',
      mode: 'autopilot',
      settings: matrix({ edit_text: 'auto', archive_item: 'ask' }),
      types: ['edit_text', 'archive_item'],
      approved: ['edit_text'],
      expected: propose('archive_item'),
    },
    {
      name: 'an approved type that is not asking changes nothing',
      mode: 'autopilot',
      settings: matrix({ archive_item: 'ask' }),
      types: ['archive_item'],
      approved: ['comment', 'move_item'],
      expected: propose('archive_item'),
    },
    {
      name: 'never blocks even when every type was approved',
      mode: 'autopilot',
      settings: matrix({ commit_sprint: 'ask', archive_item: 'never' }),
      types: ['commit_sprint', 'archive_item'],
      approved: ['commit_sprint', 'archive_item'],
      expected: blocked('archive_item'),
    },
    {
      name: 'remember is not approved by a quote that names it, nor does it let others through',
      mode: 'autopilot',
      settings: matrix({ remember: 'ask', archive_item: 'ask' }),
      types: ['archive_item', 'remember'],
      approved: ['archive_item', 'remember'],
      expected: propose('archive_item'),
    },
    // Deterministic tie-breaks.
    {
      name: 'a draft_story ask at the row level reports warmup while warm-up runs',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'ask' }),
      types: ['draft_story'],
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'a missing draft_story row reports warmup while warm-up runs',
      mode: 'autopilot',
      warmup: true,
      settings: {},
      types: ['draft_story'],
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'a warm-up ask is the deciding type over an earlier-listed ask',
      mode: 'autopilot',
      warmup: true,
      settings: matrix({ draft_story: 'auto', edit_text: 'ask' }),
      types: ['edit_text', 'draft_story'],
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'a draft_story ask after warm-up is an ordinary ask',
      mode: 'autopilot',
      warmup: false,
      settings: matrix({ draft_story: 'ask' }),
      types: ['draft_story'],
      expected: propose('draft_story', 'level'),
    },
    // remember.
    {
      name: 'remember proposes in Autopilot, even on a request with an approved quote',
      mode: 'autopilot',
      settings: matrix({ remember: 'ask' }),
      types: ['remember'],
      approval: true,
      expected: propose('remember'),
    },
    {
      name: 'remember proposes in Supervised',
      mode: 'supervised',
      settings: matrix({ remember: 'ask' }),
      types: ['remember'],
      expected: propose('remember'),
    },
    {
      name: 'remember with a bad auto row still proposes',
      mode: 'autopilot',
      settings: matrix({ remember: 'auto' }),
      types: ['remember'],
      approval: true,
      expected: propose('remember'),
    },
    {
      name: 'remember with a missing row proposes',
      mode: 'autopilot',
      settings: {},
      types: ['remember'],
      approval: true,
      expected: propose('remember'),
    },
    {
      name: 'remember never blocks',
      mode: 'autopilot',
      settings: matrix({ remember: 'never' }),
      types: ['remember'],
      expected: blocked('remember'),
    },
    {
      name: 'remember next to an approved ask still proposes',
      mode: 'autopilot',
      settings: matrix({ remember: 'ask', archive_item: 'ask' }),
      types: ['archive_item', 'remember'],
      approval: true,
      expected: propose('archive_item'),
    },
    {
      name: 'remember with a bad auto row next to auto types proposes',
      mode: 'autopilot',
      settings: matrix({ remember: 'auto', comment: 'auto' }),
      types: ['comment', 'remember'],
      expected: propose('remember'),
    },
  ];

  it.each(cases)('$name', (c) => {
    expect(
      resolveAutonomy({
        actor: anson(c.trigger ?? 'request'),
        board: board({ autonomyMode: c.mode, draftingWarmup: c.warmup ?? false }),
        settings: c.settings,
        actionTypes: c.types,
        approvedTypes: new Set(c.approval === true ? c.types : (c.approved ?? [])),
      }),
    ).toEqual(c.expected);
  });
});

function permutations<T>(items: readonly T[]): T[][] {
  if (items.length <= 1) return [[...items]];
  return items.flatMap((item, i) =>
    permutations([...items.slice(0, i), ...items.slice(i + 1)]).map((rest) => [item, ...rest]),
  );
}

describe('resolveAutonomy does not depend on the order of the action types', () => {
  interface Mix {
    name: string;
    warmup: boolean;
    settings: AutonomySettings;
    types: AutonomyActionType[];
    approved: AutonomyActionType[];
    expected: AutonomyDecision;
  }
  const mixes: Mix[] = [
    {
      name: 'several never types: the first in the canonical list is named',
      warmup: false,
      settings: matrix({
        archive_item: 'never',
        comment: 'never',
        assign: 'never',
        edit_text: 'ask',
      }),
      types: ['archive_item', 'comment', 'assign', 'edit_text'],
      approved: [],
      expected: blocked('assign'),
    },
    {
      name: 'several ask types: the first in the canonical list decides',
      warmup: false,
      settings: matrix({ archive_item: 'ask', commit_sprint: 'ask', reassign_in_progress: 'ask' }),
      types: ['archive_item', 'commit_sprint', 'reassign_in_progress', 'comment'],
      approved: [],
      expected: propose('reassign_in_progress'),
    },
    {
      name: 'a warm-up draft_story ask decides over every other ask',
      warmup: true,
      settings: matrix({ draft_story: 'auto', archive_item: 'ask', edit_text: 'ask' }),
      types: ['edit_text', 'archive_item', 'draft_story'],
      approved: [],
      expected: propose('draft_story', 'warmup'),
    },
    {
      name: 'never beats a warm-up ask and plain asks',
      warmup: true,
      settings: matrix({ draft_story: 'auto', archive_item: 'ask', move_item: 'never' }),
      types: ['draft_story', 'archive_item', 'move_item'],
      approved: ['draft_story', 'archive_item'],
      expected: blocked('move_item'),
    },
    {
      name: 'partial approval proposes the same type in every order',
      warmup: false,
      settings: matrix({ commit_sprint: 'ask', change_scope_active: 'ask', edit_text: 'auto' }),
      types: ['commit_sprint', 'change_scope_active', 'edit_text'],
      approved: ['change_scope_active'],
      expected: propose('commit_sprint'),
    },
    {
      name: 'full approval applies in every order',
      warmup: false,
      settings: matrix({ commit_sprint: 'ask', change_scope_active: 'ask', edit_text: 'auto' }),
      types: ['commit_sprint', 'change_scope_active', 'edit_text'],
      approved: ['change_scope_active', 'commit_sprint'],
      expected: apply,
    },
  ];
  it.each(mixes)('$name', (m) => {
    for (const order of permutations(m.types)) {
      expect({
        order,
        decision: resolveAutonomy({
          actor: anson(),
          board: board({ draftingWarmup: m.warmup }),
          settings: m.settings,
          actionTypes: order,
          approvedTypes: new Set(m.approved),
        }),
      }).toEqual({ order, decision: m.expected });
    }
  });
});

describe('resolveAutonomy with an empty action type list', () => {
  const input = { board: board(), settings: matrix({}), actionTypes: [], approvedTypes: NO_QUOTE };
  it('blocks Anson with autonomy_blocked and no action type', () => {
    expect(resolveAutonomy({ ...input, actor: anson() })).toEqual(blocked(null));
    expect(resolveAutonomy({ ...input, actor: anson('schedule') })).toEqual(blocked(null));
  });
  it('leaves users, the system and approved calls alone', () => {
    expect(resolveAutonomy({ ...input, actor: user })).toEqual(apply);
    expect(resolveAutonomy({ ...input, actor: system })).toEqual(apply);
    expect(resolveAutonomy({ ...input, actor: anson(), onBehalfOf: approvedBy })).toEqual(apply);
  });
});

describe('resolveAutonomy with the presets, every action type alone', () => {
  const modes: ReadonlyArray<[AutonomyMode, typeof AUTOPILOT_PRESET]> = [
    ['autopilot', AUTOPILOT_PRESET],
    ['supervised', SUPERVISED_PRESET],
  ];
  for (const [mode, preset] of modes) {
    for (const type of AUTONOMY_ACTION_TYPES) {
      it(`${mode} ${type}: ${preset[type]}, then with an approved quote`, () => {
        const base = {
          actor: anson(),
          board: board({ autonomyMode: mode, draftingWarmup: true }),
          settings: preset,
          actionTypes: [type],
        };
        const plain = resolveAutonomy({ ...base, approvedTypes: NO_QUOTE });
        const quoted = resolveAutonomy({ ...base, approvedTypes: new Set([type]) });
        if (preset[type] === 'auto') {
          expect(plain).toEqual(apply);
          expect(quoted).toEqual(apply);
          return;
        }
        expect(plain).toMatchObject({ outcome: 'propose', decidingActionType: type });
        // Only Autopilot, and never for remember, lets an approved quote turn an ask into apply.
        expect(quoted.outcome).toBe(
          mode === 'autopilot' && type !== 'remember' ? 'apply' : 'propose',
        );
      });
    }
  }
});

describe('command input schemas', () => {
  it('takes a mode from the list', () => {
    expect(autonomySetModeInput.safeParse({ mode: 'supervised' }).success).toBe(true);
    expect(autonomySetModeInput.safeParse({ mode: 'custom' }).success).toBe(false);
    expect(autonomySetModeInput.safeParse({}).success).toBe(false);
    expect(autonomySetModeInput.safeParse({ mode: 'autopilot', extra: 1 }).success).toBe(false);
  });

  it('takes one cell, refuses auto for remember and unknown types', () => {
    const ok = (v: unknown): boolean => autonomySetLevelInput.safeParse(v).success;
    expect(ok({ actionType: 'archive_item', level: 'auto' })).toBe(true);
    expect(ok({ actionType: 'remember', level: 'ask' })).toBe(true);
    expect(ok({ actionType: 'remember', level: 'never' })).toBe(true);
    expect(ok({ actionType: 'remember', level: 'auto' })).toBe(false);
    expect(ok({ actionType: 'nope', level: 'auto' })).toBe(false);
    expect(ok({ actionType: 'comment', level: 'sometimes' })).toBe(false);
    expect(ok({ actionType: 'comment', level: 'ask', viaSuggestionId: 'not-a-uuid' })).toBe(false);
    expect(ok({ actionType: 'comment', level: 'ask', viaSuggestionId: ID })).toBe(true);
  });

  it('puts the remember error on the level field', () => {
    const parsed = autonomySetLevelInput.safeParse({ actionType: 'remember', level: 'auto' });
    expect(parsed.success ? [] : parsed.error.issues.map((i) => i.path.join('.'))).toEqual([
      'level',
    ]);
  });

  it('bounds the budgets as design 4.3 says', () => {
    const ok = (runTokens: number, dayTokens: number): boolean =>
      budgetSetInput.safeParse({ runTokens, dayTokens }).success;
    expect(ok(1000, 10_000)).toBe(true);
    expect(ok(2_000_000, 200_000_000)).toBe(true);
    expect(ok(999, 10_000)).toBe(false);
    expect(ok(2_000_001, 10_000)).toBe(false);
    expect(ok(1000, 9999)).toBe(false);
    expect(ok(1000, 200_000_001)).toBe(false);
    expect(ok(1000.5, 10_000)).toBe(false);
    expect(budgetSetInput.safeParse({ runTokens: 1000 }).success).toBe(false);
  });

  it('takes no input for pause and resume', () => {
    expect(ansonPauseInput.safeParse({}).success).toBe(true);
    expect(ansonPauseInput.safeParse({ x: 1 }).success).toBe(false);
  });
});

describe('resolveAutonomy for a forced proposal (the wizard interview, design 8.2)', () => {
  const forced = (type: 'request' | 'schedule' | 'event' = 'request'): Actor => ({
    ...(anson(type) as Extract<Actor, { type: 'anson' }>),
    forceProposal: true,
  });
  const input = {
    board: board(),
    settings: matrix({}),
    approvedTypes: new Set<AutonomyActionType>(['draft_story', 'remember']),
  };

  it('proposes on Autopilot, with every type auto and the quote approved', () => {
    expect(resolveAutonomy({ ...input, actor: forced(), actionTypes: ['draft_story'] })).toEqual(
      propose('draft_story'),
    );
    expect(resolveAutonomy({ ...input, actor: anson(), actionTypes: ['draft_story'] })).toEqual(
      apply,
    );
  });

  it('proposes after warm-up, for memory and for every trigger', () => {
    for (const trigger of ['request', 'schedule', 'event'] as const) {
      expect(
        resolveAutonomy({ ...input, actor: forced(trigger), actionTypes: ['remember'] }),
      ).toEqual(propose('remember'));
    }
  });

  it('names the first type in the canonical order, whatever the order given', () => {
    const types = ['remember', 'draft_story'] as const;
    const a = resolveAutonomy({ ...input, actor: forced(), actionTypes: types });
    const b = resolveAutonomy({ ...input, actor: forced(), actionTypes: [...types].reverse() });
    expect(a).toEqual(b);
    expect(a).toMatchObject({ outcome: 'propose', cause: 'level' });
  });

  it('still blocks a paused board, a never type and a command with no action type', () => {
    expect(
      resolveAutonomy({
        ...input,
        board: board({ ansonPaused: true }),
        actor: forced(),
        actionTypes: ['draft_story'],
      }),
    ).toEqual(paused);
    expect(
      resolveAutonomy({
        ...input,
        settings: matrix({ draft_story: 'never' }),
        actor: forced(),
        actionTypes: ['draft_story'],
      }),
    ).toEqual(blocked('draft_story'));
    expect(resolveAutonomy({ ...input, actor: forced(), actionTypes: [] })).toEqual(blocked(null));
  });

  it('is ignored for a person and for an approved call', () => {
    const person = { ...user, forceProposal: true } as unknown as Actor;
    expect(resolveAutonomy({ ...input, actor: person, actionTypes: ['draft_story'] })).toEqual(
      apply,
    );
    expect(
      resolveAutonomy({
        ...input,
        actor: forced(),
        onBehalfOf: approvedBy,
        actionTypes: ['draft_story'],
      }),
    ).toEqual(apply);
  });
});
