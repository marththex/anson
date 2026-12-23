import { boardArchive, boardCreate, boardRestore, boardUpdate } from './board.js';
import { columnArchive, columnCreate, columnReorder, columnUpdate } from './columns.js';
import { itemAssign, itemCreate, itemToggleCriterion, itemUpdate } from './items.js';
import { memberAdd, memberRemove, memberSetRole } from './members.js';
import type { AnyCommandDef } from './types.js';

/**
 * Every command of the production registry. Each command module exports its definitions built
 * with `defineCommand`; add them here. The pipeline test builds its own registry from test-only
 * definitions, so nothing fake ever lands in this list.
 */
export const COMMAND_DEFINITIONS: readonly AnyCommandDef[] = [
  boardCreate,
  boardUpdate,
  boardArchive,
  boardRestore,
  columnCreate,
  columnUpdate,
  columnReorder,
  columnArchive,
  memberAdd,
  memberSetRole,
  memberRemove,
  itemCreate,
  itemUpdate,
  itemToggleCriterion,
  itemAssign,
];
