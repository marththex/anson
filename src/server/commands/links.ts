import type { AutonomyActionType } from '../../shared/autonomy.js';
import type { LinkTypeName } from '../../shared/commands/common.js';
import { itemLinkInput, itemUnlinkInput } from '../../shared/commands/items.js';
import { commandError } from '../../shared/errors.js';
import { err, ok } from '../../shared/result.js';
import type { Result } from '../../shared/result.js';
import type { Tx } from '../db/tx.js';
import { validateLink } from '../domain/rules.js';
import type { LinkEdge } from '../domain/rules.js';
import { defineCommand } from './define.js';
import { fieldDiffs } from './field-diff.js';
import { itemNotFound, loadItems } from './items.js';
import type { ItemRecord } from './items.js';
import { itemSnap } from './snap.js';
import type { NewEvent } from './types.js';

/** Constraints a link write may hit. The rules run first (`validateLink`), so these are the
 * second line of defence: a duplicate or self link is `invalid_link` (422), an item that is not on
 * this board `not_found`. */
const LINK_CONSTRAINT_ERRORS = {
  item_links_active_key: 'invalid_link',
  item_links_not_self_check: 'invalid_link',
  item_links_from_fkey: 'not_found',
  item_links_to_fkey: 'not_found',
} as const;

const snapOf = (item: ItemRecord) =>
  itemSnap({
    group: item.group,
    points: item.points,
    sprintId: item.sprintId,
    archived: item.archived,
    columnId: item.columnId,
  });

interface LinkFacts {
  linkId: string;
  fromItemId: string;
  toItemId: string;
  type: LinkTypeName;
}

const linkEvent = (type: 'item.linked' | 'item.unlinked', from: ItemRecord, link: LinkFacts) => {
  const facts = {
    linkId: link.linkId,
    fromItemId: link.fromItemId,
    toItemId: link.toItemId,
    type: link.type,
  };
  const event: NewEvent = {
    entityType: 'item',
    entityId: from.id,
    // A link is its own row and does not bump either item's version.
    entityVersion: from.version,
    type,
    undoable: true,
    payload: {
      before: type === 'item.linked' ? {} : facts,
      after: type === 'item.linked' ? facts : {},
      snap: snapOf(from),
    },
  };
  return event;
};

interface LinkState {
  from: ItemRecord;
  to: ItemRecord;
  /** The open links of the board (removed ones left out). */
  open: LinkEdge[];
}

/**
 * Links two items of this board (REQ-ITM-04). Types: `blocks` (directed: `fromItemId` blocks
 * `toItemId`), `relates` and `duplicates` (symmetric). Both items are locked in id order; an id of
 * another board is `not_found`. A link to itself, a duplicate (for `relates` and `duplicates` in
 * either direction) and a `blocks` link that closes a blocks cycle are `invalid_link` (422), from
 * `validateLink`; the partial unique index `item_links_active_key` is the backstop. An archived
 * item at either end is `invalid_state`. The same pair can be linked again after an unlink.
 *
 * Unversioned (a link is a row of its own; neither item's version moves). One event `item.linked`
 * on the `from` item (`after` holds `linkId`, `fromItemId`, `toItemId`, `type`; the `to` item's
 * history reads it through `after.toItemId`). Autonomy: `link_items`. The value is the link.
 */
export const itemLink = defineCommand({
  name: 'item.link',
  input: itemLinkInput,
  minRole: 'member',
  ansonAllowed: true,
  preview: (input) =>
    fieldDiffs([
      ['links', null, { fromItemId: input.fromItemId, toItemId: input.toItemId, type: input.type }],
    ]),
  versionOf: null,
  constraintErrors: LINK_CONSTRAINT_ERRORS,
  actionTypes: (): AutonomyActionType[] => ['link_items'],
  async load(tx, ctx, input): Promise<Result<LinkState>> {
    const boardId = ctx.board.id;
    const items = await loadItems(tx, boardId, [input.fromItemId, input.toItemId]);
    const from = items.get(input.fromItemId);
    const to = items.get(input.toItemId);
    if (from === undefined || to === undefined) return itemNotFound();
    const rows = await tx.query<{ from_item_id: string; to_item_id: string; type: LinkTypeName }>(
      `SELECT from_item_id, to_item_id, type FROM item_links
        WHERE board_id = $1 AND removed_at IS NULL`,
      [boardId],
    );
    const open = rows.map((r) => ({
      fromItemId: r.from_item_id,
      toItemId: r.to_item_id,
      type: r.type,
    }));
    return ok({ from, to, open });
  },
  async run(tx, ctx, input, { from, to, open }) {
    if (ctx.actorUserId === null) throw new Error('item.link needs an acting user');
    const valid = validateLink(open, input);
    if (!valid.ok) return valid;
    if (from.archived || to.archived) {
      return err(commandError('invalid_state', 'An archived item cannot be linked.'));
    }
    const rows = await tx.query<{ id: string }>(
      `INSERT INTO item_links (board_id, from_item_id, to_item_id, type, created_by, created_at)
       VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
      [ctx.board.id, from.id, to.id, input.type, ctx.actorUserId, ctx.now],
    );
    const linkId = rows[0]?.id;
    if (linkId === undefined) throw new Error('link insert returned no row');
    const link: LinkFacts = {
      linkId,
      fromItemId: from.id,
      toItemId: to.id,
      type: input.type,
    };
    return ok({ value: link, events: [linkEvent('item.linked', from, link)] });
  },
});

interface UnlinkState {
  link: LinkFacts & { removed: boolean };
  from: ItemRecord;
}

/** Looks the link up on this board, then locks the items it joins (id order). */
async function loadLink(tx: Tx, boardId: string, linkId: string): Promise<Result<UnlinkState>> {
  const rows = await tx.query<{
    id: string;
    from_item_id: string;
    to_item_id: string;
    type: LinkTypeName;
    removed: boolean;
  }>(
    `SELECT id, from_item_id, to_item_id, type, removed_at IS NOT NULL AS removed
       FROM item_links WHERE board_id = $1 AND id = $2 FOR NO KEY UPDATE`,
    [boardId, linkId],
  );
  const row = rows[0];
  if (row === undefined) return err(commandError('not_found', 'Link not found.'));
  const items = await loadItems(tx, boardId, [row.from_item_id, row.to_item_id]);
  const from = items.get(row.from_item_id);
  if (from === undefined) return itemNotFound();
  return ok({
    from,
    link: {
      linkId: row.id,
      fromItemId: row.from_item_id,
      toItemId: row.to_item_id,
      type: row.type,
      removed: row.removed,
    },
  });
}

/**
 * Removes a link (REQ-ITM-04#3): `removed_at` is set and the row stays. A link id of another board
 * or an unknown one is `not_found`; a link that is already removed succeeds with no event (a
 * repeated click is harmless). Archived items do not block it. One event `item.unlinked` on the
 * `from` item (`before` holds the link's facts, so an undo can link the pair again). Autonomy:
 * `link_items`. Unversioned.
 */
export const itemUnlink = defineCommand({
  name: 'item.unlink',
  input: itemUnlinkInput,
  minRole: 'member',
  ansonAllowed: true,
  preview: (_input, state: UnlinkState) =>
    fieldDiffs([
      [
        'links',
        {
          fromItemId: state.link.fromItemId,
          toItemId: state.link.toItemId,
          type: state.link.type,
        },
        null,
      ],
    ]),
  versionOf: null,
  actionTypes: (): AutonomyActionType[] => ['link_items'],
  load: (tx, ctx, input) => loadLink(tx, ctx.board.id, input.linkId),
  async run(tx, ctx, _input, { link, from }) {
    const { removed, ...facts } = link;
    if (removed) return ok({ value: facts, events: [] });
    await tx.query(
      'UPDATE item_links SET removed_at = $3 WHERE board_id = $1 AND id = $2 AND removed_at IS NULL',
      [ctx.board.id, link.linkId, ctx.now],
    );
    return ok({ value: facts, events: [linkEvent('item.unlinked', from, facts)] });
  },
});
