import { z } from 'zod';
import {
  Criteria,
  Id,
  ItemRef,
  ItemType,
  Labels,
  LinkType,
  Points,
  Position,
  Priority,
  Ver,
  multilineText,
  nonBlankText,
  trimmedMultilineText,
  trimmedText,
  hasAnyKey,
} from './common.js';

const Title = trimmedText(200);
const Description = multilineText(20000);

export const itemCreateInput = z.strictObject({
  type: ItemType,
  title: Title,
  description: Description.optional(),
  parentId: Id.optional(),
  points: Points.optional(),
  priority: Priority.optional(),
  assigneeId: Id.optional(),
  labels: Labels.optional(),
  criteria: Criteria.optional(),
  sprintId: Id.optional(),
  columnId: Id.optional(),
  position: Position.optional(),
});
export type ItemCreateInput = z.infer<typeof itemCreateInput>;

export const itemChanges = z
  .strictObject({
    title: Title.optional(),
    description: Description.optional(),
    criteria: Criteria.optional(),
    points: Points.optional(),
    priority: Priority.optional(),
    labels: Labels.optional(),
    parentId: Id.nullable().optional(),
    blockedReason: trimmedMultilineText(500).nullable().optional(),
  })
  .refine(hasAnyKey, { message: 'at least one change is required' });
export type ItemChanges = z.infer<typeof itemChanges>;

export const itemUpdateInput = ItemRef.extend({ changes: itemChanges });
export type ItemUpdateInput = z.infer<typeof itemUpdateInput>;

export const itemToggleCriterionInput = ItemRef.extend({ criterionId: Id, done: z.boolean() });
export type ItemToggleCriterionInput = z.infer<typeof itemToggleCriterionInput>;

export const itemAssignInput = ItemRef.extend({ assigneeId: Id.nullable() });
export type ItemAssignInput = z.infer<typeof itemAssignInput>;

export const itemMoveInput = ItemRef.extend({ columnId: Id, position: Position.optional() });
export type ItemMoveInput = z.infer<typeof itemMoveInput>;

export const itemRankInput = ItemRef.extend({ position: Position });
export type ItemRankInput = z.infer<typeof itemRankInput>;

export const itemSetSprintInput = ItemRef.extend({ sprintId: Id.nullable() });
export type ItemSetSprintInput = z.infer<typeof itemSetSprintInput>;

export const itemArchiveInput = ItemRef.extend({ archiveChildren: z.boolean().optional() });
export type ItemArchiveInput = z.infer<typeof itemArchiveInput>;
export const itemUnarchiveInput = itemArchiveInput;
export type ItemUnarchiveInput = ItemArchiveInput;

export const itemLinkInput = z.strictObject({
  fromItemId: Id,
  toItemId: Id,
  type: LinkType,
});
export type ItemLinkInput = z.infer<typeof itemLinkInput>;

export const itemUnlinkInput = z.strictObject({ linkId: Id });
export type ItemUnlinkInput = z.infer<typeof itemUnlinkInput>;

export const commentAddInput = z.strictObject({ itemId: Id, body: nonBlankText(5000) });
export type CommentAddInput = z.infer<typeof commentAddInput>;

export const commentEditInput = z.strictObject({
  commentId: Id,
  expectedVersion: Ver,
  body: nonBlankText(5000),
});
export type CommentEditInput = z.infer<typeof commentEditInput>;

export const commentArchiveInput = z.strictObject({ commentId: Id, expectedVersion: Ver });
export type CommentArchiveInput = z.infer<typeof commentArchiveInput>;
