/**
 * The item write tools of Anson (design 7.4, REQ-TOOL-01): `create_item`, `update_item`,
 * `assign_item`, `move_item`, `rank_item`, `set_item_sprint`, `archive_item`, `link_items`,
 * `unlink_items` and `comment_on_item`. Each turns the names of the model (item keys, sprint, member
 * and column names) into ids on the run's board only (`BoardLookup`), builds the input of one
 * command by copying the fields it names (nothing else a model sent is forwarded) and calls it
 * through `write`. An item is addressed by key and `expectedVersion`; the version check, the
 * autonomy decision (apply, propose or block) and the approval quote are the command layer's.
 */
import type { ToolHandler } from './index.js';
import { BoardLookup, defined, pick, precheck, record, write } from './write-common.js';
import type { ItemRow, ItemSet } from './write-common.js';

type Describe = (value: unknown) => Record<string, unknown>;

/** The result of a change to one item: its key and its new version. */
const itemChanged =
  (key: string): Describe =>
  (value) => ({ key, ...pick(value, ['version']) });

/**
 * The criteria of an `update_item` as the command wants them: a text the item already has keeps its
 * id (and so its done state), the others are new. Each existing criterion matches at most once, so a
 * repeated text stays repeated.
 */
export function criteriaInput(
  texts: readonly string[],
  current: ItemRow['criteria'],
): { id?: string; text: string }[] {
  const free = [...current];
  return texts.map((text) => {
    const at = free.findIndex((c) => c.text === text);
    if (at < 0) return { text };
    const [match] = free.splice(at, 1);
    return match === undefined ? { text } : { id: match.id, text };
  });
}

export const createItem: ToolHandler<'create_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'create_item', args, lookup);
  if (refused !== undefined) return refused;
  let parentId: string | undefined;
  if (args.parentKey !== undefined) {
    const parent = await lookup.item(args.parentKey);
    if (!parent.ok) return parent.error;
    parentId = parent.value.id;
  }
  let assigneeId: string | undefined;
  if (args.assignee !== undefined) {
    const person = await lookup.member(args.assignee);
    if (!person.ok) return person.error;
    assigneeId = person.value;
  }
  let sprintId: string | undefined;
  if (args.sprint !== undefined) {
    const sprint = await lookup.sprint(args.sprint);
    if (!sprint.ok) return sprint.error;
    sprintId = sprint.value;
  }
  return write(ctx, {
    command: 'item.create',
    reason: args.reason,
    input: defined({
      type: args.type,
      title: args.title,
      description: args.description,
      parentId,
      points: args.points,
      priority: args.priority,
      assigneeId,
      labels: args.labels,
      criteria: args.criteria?.map((text) => ({ text })),
      sprintId,
    }),
    describe: (value) => pick(value, ['key', 'version']),
  });
};

export const updateItem: ToolHandler<'update_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'update_item', args, lookup);
  if (refused !== undefined) return refused;
  const keys = args.parentKey === undefined || args.parentKey === null ? [] : [args.parentKey];
  const items = await lookup.items([args.key, ...keys]);
  if (!items.ok) return items.error;
  const item = items.value.row(args.key);
  const parentId =
    args.parentKey === undefined
      ? undefined
      : args.parentKey === null
        ? null
        : items.value.row(args.parentKey).id;
  return write(ctx, {
    command: 'item.update',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: {
      itemId: item.id,
      expectedVersion: args.expectedVersion,
      changes: defined({
        title: args.title,
        description: args.description,
        criteria:
          args.criteria === undefined ? undefined : criteriaInput(args.criteria, item.criteria),
        points: args.points,
        priority: args.priority,
        labels: args.labels,
        parentId,
        blockedReason: args.blockedReason,
      }),
    },
    describe: itemChanged(args.key),
  });
};

export const assignItem: ToolHandler<'assign_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'assign_item', args, lookup);
  if (refused !== undefined) return refused;
  const item = await lookup.item(args.key);
  if (!item.ok) return item.error;
  let assigneeId: string | null = null;
  if (args.assignee !== null) {
    const person = await lookup.member(args.assignee);
    if (!person.ok) return person.error;
    assigneeId = person.value;
  }
  return write(ctx, {
    command: 'item.assign',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: { itemId: item.value.id, expectedVersion: args.expectedVersion, assigneeId },
    describe: itemChanged(args.key),
  });
};

/** `{afterItemId}` or `{beforeItemId}` for the neighbour the model named, or undefined. */
function position(
  args: { after?: string | undefined; before?: string | undefined },
  items: ItemSet,
): { afterItemId: string } | { beforeItemId: string } | undefined {
  if (args.after !== undefined) return { afterItemId: items.row(args.after).id };
  if (args.before !== undefined) return { beforeItemId: items.row(args.before).id };
  return undefined;
}

function neighbours(args: {
  key: string;
  after?: string | undefined;
  before?: string | undefined;
}) {
  return [
    args.key,
    ...(args.after === undefined ? [] : [args.after]),
    ...(args.before === undefined ? [] : [args.before]),
  ];
}

export const moveItem: ToolHandler<'move_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'move_item', args, lookup);
  if (refused !== undefined) return refused;
  const items = await lookup.items(neighbours(args));
  if (!items.ok) return items.error;
  const column = await lookup.column(args.column);
  if (!column.ok) return column.error;
  const place = position(args, items.value);
  const item = items.value.row(args.key);
  return write(ctx, {
    command: 'item.move',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: defined({
      itemId: item.id,
      expectedVersion: args.expectedVersion,
      columnId: column.value,
      position: place,
    }),
    describe: (value) => {
      const warning = record(record(value).wipWarning);
      const wip = pick(warning, ['limit', 'count']);
      return {
        key: args.key,
        ...pick(value, ['version']),
        ...(Object.keys(wip).length === 2 ? { wipWarning: wip } : {}),
      };
    },
  });
};

export const rankItem: ToolHandler<'rank_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'rank_item', args, lookup);
  if (refused !== undefined) return refused;
  const items = await lookup.items(neighbours(args));
  if (!items.ok) return items.error;
  const place = position(args, items.value);
  // The schema demands one of after and before for a rank, so a missing place is a bug.
  if (place === undefined) throw new Error('rank_item without a place');
  const item = items.value.row(args.key);
  return write(ctx, {
    command: 'item.rank',
    reason: args.reason,
    input: { itemId: item.id, expectedVersion: args.expectedVersion, position: place },
    describe: itemChanged(args.key),
  });
};

export const setItemSprint: ToolHandler<'set_item_sprint'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'set_item_sprint', args, lookup);
  if (refused !== undefined) return refused;
  const item = await lookup.item(args.key);
  if (!item.ok) return item.error;
  let sprintId: string | null = null;
  if (args.sprint !== null) {
    const sprint = await lookup.sprint(args.sprint);
    if (!sprint.ok) return sprint.error;
    sprintId = sprint.value;
  }
  return write(ctx, {
    command: 'item.setSprint',
    reason: args.reason,
    input: { itemId: item.value.id, expectedVersion: args.expectedVersion, sprintId },
    describe: itemChanged(args.key),
  });
};

export const archiveItem: ToolHandler<'archive_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'archive_item', args, lookup);
  if (refused !== undefined) return refused;
  const item = await lookup.item(args.key);
  if (!item.ok) return item.error;
  return write(ctx, {
    command: 'item.archive',
    reason: args.reason,
    quote: args.confirmsUserRequest,
    input: defined({
      itemId: item.value.id,
      expectedVersion: args.expectedVersion,
      archiveChildren: args.archiveChildren,
    }),
    describe: itemChanged(args.key),
  });
};

export const linkItems: ToolHandler<'link_items'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'link_items', args, lookup);
  if (refused !== undefined) return refused;
  const items = await lookup.items([args.from, args.to]);
  if (!items.ok) return items.error;
  const from = items.value.row(args.from);
  const to = items.value.row(args.to);
  return write(ctx, {
    command: 'item.link',
    reason: args.reason,
    input: { fromItemId: from.id, toItemId: to.id, type: args.type },
    describe: (value) => ({ fromKey: args.from, toKey: args.to, ...pick(value, ['type']) }),
  });
};

export const unlinkItems: ToolHandler<'unlink_items'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'unlink_items', args, lookup);
  if (refused !== undefined) return refused;
  const items = await lookup.items([args.from, args.to]);
  if (!items.ok) return items.error;
  const from = items.value.row(args.from);
  const to = items.value.row(args.to);
  const link = await lookup.link(from.id, to.id, args.type);
  if (!link.ok) return link.error;
  return write(ctx, {
    command: 'item.unlink',
    reason: args.reason,
    input: { linkId: link.value },
    describe: (value) => ({ fromKey: args.from, toKey: args.to, ...pick(value, ['type']) }),
  });
};

export const commentOnItem: ToolHandler<'comment_on_item'> = async (args, ctx) => {
  const lookup = new BoardLookup(ctx);
  const refused = await precheck(ctx, 'comment_on_item', args, lookup);
  if (refused !== undefined) return refused;
  const item = await lookup.item(args.key);
  if (!item.ok) return item.error;
  return write(ctx, {
    command: 'comment.add',
    reason: args.reason,
    input: { itemId: item.value.id, body: args.body },
    describe: (value) => ({ key: args.key, ...pick(value, ['commentId']) }),
  });
};

/** The handlers of this file, by tool name. */
export const ITEM_WRITE_HANDLERS = {
  create_item: createItem,
  update_item: updateItem,
  assign_item: assignItem,
  move_item: moveItem,
  rank_item: rankItem,
  set_item_sprint: setItemSprint,
  archive_item: archiveItem,
  link_items: linkItems,
  unlink_items: unlinkItems,
  comment_on_item: commentOnItem,
} as const;
