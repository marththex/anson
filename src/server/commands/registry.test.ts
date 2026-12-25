import { z } from 'zod';
import { ok } from '../../shared/result.js';
import { defineCommand, defineNewBoardCommand } from './define.js';
import { COMMAND_DEFINITIONS } from './definitions.js';
import { commandRegistry, createRegistry } from './registry.js';
import { INTERNAL_UNDO_COMMANDS } from './undo-commands.js';

/** The Anson allow-list of design 4.3 (`ansonAllowed: true`), as a golden copy. "All `item.*`"
 * is spelled out from the command table. Everything else is false, including `styleGuide.propose`. */
const GOLDEN_ANSON_ALLOWED = [
  'chart.pin',
  'comment.add',
  'comment.edit',
  'item.archive',
  'item.assign',
  'item.create',
  'item.link',
  'item.move',
  'item.rank',
  'item.setSprint',
  'item.toggleCriterion',
  'item.unarchive',
  'item.unlink',
  'item.update',
  'memory.forget',
  'memory.remember',
  'report.addSection',
  'report.create',
  'report.generate',
  'retro.open',
  'retro.setSummary',
  'sprint.complete',
  'sprint.create',
  'sprint.setCapacity',
  'sprint.start',
  'sprint.update',
].sort();

/** A value that returns itself for every property read and call, to run `actionTypes` without
 * knowing what state its command loads. */
function everythingProbe(): never {
  const target = function probe(): void {};
  const probe: unknown = new Proxy(target, {
    get: (_t, key) => {
      if (key === Symbol.toPrimitive) return () => '';
      if (key === Symbol.iterator) return function* iterate() {};
      return probe;
    },
    apply: () => probe,
  });
  return probe as never;
}

const noop = { input: z.strictObject({}), minRole: 'member' as const };
const run = (): ReturnType<Parameters<typeof defineCommand>[0]['run']> =>
  Promise.resolve(ok({ value: null, events: [] }));

describe('command registry', () => {
  it('registers every command of the production list once', () => {
    const names = COMMAND_DEFINITIONS.map((d) => d.name);
    expect(new Set(names).size).toBe(names.length);
    expect(commandRegistry.list().map((d) => d.name)).toEqual(names);
  });

  it('allows Anson exactly the commands of the golden list (design 4.3)', () => {
    for (const def of commandRegistry.list()) {
      expect({ name: def.name, ansonAllowed: def.ansonAllowed }).toEqual({
        name: def.name,
        ansonAllowed: GOLDEN_ANSON_ALLOWED.includes(def.name),
      });
    }
    // Every allowed name is on the golden list; the list fills as commands are defined.
    expect(
      commandRegistry.ansonAllowedNames().filter((n) => !GOLDEN_ANSON_ALLOWED.includes(n)),
    ).toEqual([]);
  });

  it('makes every ansonAllowed command declare a non-empty actionTypes list (REQ-AUTO-02)', () => {
    const allowed = commandRegistry.list().filter((d) => d.ansonAllowed);
    expect(allowed.length).toBeGreaterThan(0);
    for (const def of allowed) {
      expect({ name: def.name, declared: def.declaresActionTypes }).toEqual({
        name: def.name,
        declared: true,
      });
      // Whatever the input and the loaded state, the list is never empty. The probe answers every
      // property read, call and comparison with another probe, so each branch of a command's
      // `actionTypes` that depends on state falls through to its base type.
      const probe = everythingProbe();
      const types = def.actionTypes(probe, probe);
      expect({ name: def.name, declaresSome: types.length > 0 }).toEqual({
        name: def.name,
        declaresSome: true,
      });
    }
  });

  it('refuses an ansonAllowed command that declares no actionTypes', () => {
    const open = defineCommand({
      name: 'area.open',
      versionOf: null,
      ...noop,
      ansonAllowed: true,
      run,
    });
    expect(open.declaresActionTypes).toBe(false);
    expect(() => createRegistry([open])).toThrow('must declare its actionTypes');
    // A command Anson cannot call needs no declaration.
    const closed = defineCommand({ name: 'area.closed', versionOf: null, ...noop, run });
    expect(closed.declaresActionTypes).toBe(false);
    expect(() => createRegistry([closed])).not.toThrow();
  });

  it('keeps the golden list free of duplicates and of commands that must stay closed', () => {
    expect(new Set(GOLDEN_ANSON_ALLOWED).size).toBe(GOLDEN_ANSON_ALLOWED.length);
    for (const closed of ['styleGuide.propose', 'retro.addItem', 'board.update', 'undo.event']) {
      expect(GOLDEN_ANSON_ALLOWED).not.toContain(closed);
    }
  });

  it('registers undo.event and undo.run for members only, and no internal inverse at all', () => {
    for (const name of ['undo.event', 'undo.run']) {
      expect(commandRegistry.get(name)).toMatchObject({
        minRole: 'member',
        ansonAllowed: false,
        systemMode: 'never',
      });
      expect(GOLDEN_ANSON_ALLOWED).not.toContain(name);
    }
    // The internal inverses (cascade unarchive, comment unarchive, edit replay, memory forget and restore, sprint archive,
    // capacity restore, start and completion reverts) are not commands: no route, user or Anson tool can name them.
    expect(INTERNAL_UNDO_COMMANDS.map((d) => d.name).sort()).toEqual([
      'undo.capacityRestore',
      'undo.commentArchive',
      'undo.commentEdit',
      'undo.commentRestore',
      'undo.completeRevert',
      'undo.itemUnarchive',
      'undo.memoryArchive',
      'undo.memoryRestore',
      'undo.sprintArchive',
      'undo.sprintRestore',
      'undo.startRevert',
    ]);
    for (const def of INTERNAL_UNDO_COMMANDS) {
      expect(commandRegistry.get(def.name)).toBeUndefined();
      expect(GOLDEN_ANSON_ALLOWED).not.toContain(def.name);
      expect(def).toMatchObject({ ansonAllowed: false, proposable: false, systemMode: 'never' });
    }
    expect(commandRegistry.get('comment.unarchive')).toBeUndefined();
  });

  it('defaults ansonAllowed and proposable to false and actionTypes to none', () => {
    const def = defineCommand({ name: 'area.verb', versionOf: null, ...noop, run });
    expect(def).toMatchObject({
      scope: 'board',
      ansonAllowed: false,
      proposable: false,
      systemMode: 'never',
      requiresAdmin: false,
      allowsArchivedBoard: false,
    });
    expect(def.actionTypes({}, undefined)).toEqual([]);
    expect(def.versionOf({}, undefined)).toBeNull();
  });

  it('flags a definition that is allowed for Anson in the allow-list check', () => {
    const registry = createRegistry([
      defineCommand({
        name: 'board.update',
        versionOf: null,
        ...noop,
        ansonAllowed: true,
        actionTypes: () => ['edit_fields'],
        run,
      }),
    ]);
    expect(registry.ansonAllowedNames()).toEqual(['board.update']);
    expect(GOLDEN_ANSON_ALLOWED).not.toContain('board.update');
  });

  it('rejects duplicate names and bad names', () => {
    const def = defineCommand({ name: 'area.verb', versionOf: null, ...noop, run });
    expect(() => createRegistry([def, def])).toThrow('already registered');
    for (const name of ['verb', 'Area.verb', 'area.', 'area.verb-x', 'a b.c']) {
      expect(() =>
        createRegistry([defineCommand({ name, versionOf: null, ...noop, run })]),
      ).toThrow('area.verb');
    }
  });

  it('rejects combinations the pipeline cannot honour', () => {
    expect(() =>
      createRegistry([
        defineCommand({ name: 'a.b', versionOf: null, ...noop, allowsArchivedBoard: true, run }),
      ]),
    ).toThrow('requiresAdmin');
    expect(() =>
      createRegistry([
        defineCommand({
          name: 'a.b',
          versionOf: null,
          ...noop,
          ansonAllowed: true,
          actionTypes: () => ['edit_fields'],
          systemMode: 'only',
          run,
        }),
      ]),
    ).toThrow('system-only');
    for (const extra of [{ ansonAllowed: true }, { systemMode: 'allowed' as const }]) {
      expect(() =>
        createRegistry([
          defineNewBoardCommand({
            name: 'a.b',
            input: z.strictObject({}),
            ...extra,
            run: () => Promise.resolve(ok({ value: null, events: [] })),
          }),
        ]),
      ).toThrow('signed-in users');
    }
  });

  it('records whether a command declared a version check', () => {
    const none = defineCommand({ name: 'area.verb', ...noop, versionOf: null, run });
    expect(none.versioned).toBe(false);
    const checked = defineCommand({
      name: 'area.edit',
      ...noop,
      versionOf: () => ({ expected: 1, actual: 2, current: {} }),
      run,
    });
    expect(checked.versioned).toBe(true);
    expect(checked.versionOf({}, undefined)).toEqual({ expected: 1, actual: 2, current: {} });
  });

  it('looks up by name', () => {
    const def = defineCommand({ name: 'area.verb', versionOf: null, ...noop, run });
    const registry = createRegistry([def]);
    expect(registry.get('area.verb')).toBe(def);
    expect(registry.get('area.other')).toBeUndefined();
  });
});
