/**
 * The sprint write tools of Anson (design 7.4, REQ-TOOL-01): `create_sprint`, `update_sprint`,
 * `start_sprint`, `complete_sprint` and `set_sprint_capacity`. Sprints and members are named by
 * name and resolved on the run's board only (`BoardLookup`); a name that two sprints share is
 * `ambiguous`, never a guess. The commands do the rest: dates, overlap, the version check and the
 * autonomy decision (starting and completing a sprint ask first, and only the user's own words in
 * chat, checked by the approval quote, let them apply).
 */
import { err, ok } from '../../../shared/result.js';
import type { Result } from '../../../shared/result.js';
import type { ToolOutcome } from '../run-types.js';
import type { ToolHandler } from './index.js';
import { BoardLookup, defined, pick, precheck, record, write } from './write-common.js';

const CARRY_KEYWORDS: ReadonlySet<string> = new Set(['next_sprint', 'backlog']);

export const createSprint: ToolHandler<'create_sprint'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'create_sprint', args, lookup);
  if (refused !== undefined) return refused;
  return write(ctx, {
    command: 'sprint.create',
    reason: args.reason,
    input: defined({
      name: args.name,
      goal: args.goal,
      startDate: args.startDate,
      endDate: args.endDate,
    }),
    describe: (value) =>
      pick(value, ['sprintId', 'number', 'name', 'startDate', 'endDate', 'version']),
  });
};

export const updateSprint: ToolHandler<'update_sprint'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'update_sprint', args, lookup);
  if (refused !== undefined) return refused;
  const sprint = await lookup.sprint(args.sprint);
  if (!sprint.ok) return sprint.error;
  return write(ctx, {
    command: 'sprint.update',
    reason: args.reason,
    input: defined({
      sprintId: sprint.value,
      expectedVersion: args.expectedVersion,
      name: args.name,
      goal: args.goal,
      startDate: args.startDate,
      endDate: args.endDate,
      notes: args.notes,
    }),
    describe: (value) => pick(value, ['sprintId', 'version']),
  });
};

export const startSprint: ToolHandler<'start_sprint'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'start_sprint', args, lookup);
  if (refused !== undefined) return refused;
  const sprint = await lookup.sprint(args.sprint);
  if (!sprint.ok) return sprint.error;
  return write(ctx, {
    command: 'sprint.start',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: defined({
      sprintId: sprint.value,
      expectedVersion: args.expectedVersion,
      allowEmpty: args.allowEmpty,
    }),
    describe: (value) =>
      pick(value, ['sprintId', 'version', 'committedPoints', 'committedItemCount']),
  });
};

/** The carry-over of a completion: item keys to ids and sprint names to ids, on the run's board. */
async function carryOver(
  lookup: BoardLookup,
  entries: readonly { key: string; to: string }[],
): Promise<Result<{ itemId: string; to: string }[], ToolOutcome>> {
  if (entries.length === 0) return ok([]);
  const items = await lookup.items(entries.map((e) => e.key));
  if (!items.ok) return err(items.error);
  const sprints = new Map<string, string>();
  for (const name of new Set(entries.map((e) => e.to))) {
    // `next_sprint` and `backlog` are the two words of the command; any other target is a sprint.
    if (CARRY_KEYWORDS.has(name)) continue;
    const sprint = await lookup.sprint(name);
    if (!sprint.ok) return err(sprint.error);
    sprints.set(name, sprint.value);
  }
  return ok(
    entries.map((e) => ({ itemId: items.value.row(e.key).id, to: sprints.get(e.to) ?? e.to })),
  );
}

export const completeSprint: ToolHandler<'complete_sprint'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'complete_sprint', args, lookup);
  if (refused !== undefined) return refused;
  const sprint = await lookup.sprint(args.sprint);
  if (!sprint.ok) return sprint.error;
  const carried =
    args.carryOver === undefined ? undefined : await carryOver(lookup, args.carryOver);
  if (carried !== undefined && !carried.ok) return carried.error;
  return write(ctx, {
    command: 'sprint.complete',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: defined({
      sprintId: sprint.value,
      expectedVersion: args.expectedVersion,
      carryOver: carried?.value,
      defaultCarryOver: args.defaultCarryOver,
    }),
    describe: (value) => ({
      ...pick(value, [
        'sprintId',
        'version',
        'completedPoints',
        'completedItemCount',
        'createdSprintId',
      ]),
      carriedItemCount: Array.isArray(record(value).carried)
        ? (record(value).carried as unknown[]).length
        : 0,
    }),
  });
};

export const setSprintCapacity: ToolHandler<'set_sprint_capacity'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'set_sprint_capacity', args, lookup);
  if (refused !== undefined) return refused;
  const sprint = await lookup.sprint(args.sprint);
  if (!sprint.ok) return sprint.error;
  const member = await lookup.member(args.member);
  if (!member.ok) return member.error;
  return write(ctx, {
    command: 'sprint.setCapacity',
    reason: args.reason,
    input: {
      sprintId: sprint.value,
      userId: member.value,
      daysOff: args.daysOff,
      focusFactor: args.focusFactor,
    },
    describe: (value) =>
      pick(value, ['sprintId', 'daysOff', 'focusFactor', 'availableDays', 'capacityDays']),
  });
};

/** The handlers of this file, by tool name. */
export const SPRINT_WRITE_HANDLERS = {
  create_sprint: createSprint,
  update_sprint: updateSprint,
  start_sprint: startSprint,
  complete_sprint: completeSprint,
  set_sprint_capacity: setSprintCapacity,
} as const;
