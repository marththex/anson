import {
  ansonPause,
  ansonResume,
  autonomySetLevel,
  autonomySetMode,
  budgetSet,
} from './autonomy-commands.js';
import { boardArchive, boardCreate, boardRestore, boardUpdate } from './board.js';
import { commentAdd, commentArchive, commentEdit } from './comments.js';
import { columnArchive, columnCreate, columnReorder, columnUpdate } from './columns.js';
import { itemArchive, itemUnarchive } from './item-archive.js';
import { itemMove, itemRank, itemSetSprint } from './item-moves.js';
import { itemAssign, itemCreate, itemToggleCriterion, itemUpdate } from './items.js';
import { itemLink, itemUnlink } from './links.js';
import { memoryForget, memoryRemember } from './memory.js';
import { memberAdd, memberRemove, memberSetRole } from './members.js';
import { proposalAccept, proposalCreate, proposalExpire, proposalReject } from './proposals.js';
import { rankRebalance } from './rebalance.js';
import { sprintComplete, sprintStart } from './sprint-lifecycle.js';
import { sprintCreate, sprintSetCapacity, sprintUpdate } from './sprint-planning.js';
import { suggestionDecide } from './suggestions.js';
import type { AnyCommandDef } from './types.js';
import { undoEvent } from './undo.js';
import { undoRun } from './undo-run.js';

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
  itemMove,
  itemRank,
  itemSetSprint,
  itemArchive,
  itemUnarchive,
  itemLink,
  itemUnlink,
  rankRebalance,
  commentAdd,
  commentEdit,
  commentArchive,
  sprintCreate,
  sprintUpdate,
  sprintSetCapacity,
  sprintStart,
  sprintComplete,
  autonomySetMode,
  autonomySetLevel,
  budgetSet,
  ansonPause,
  ansonResume,
  memoryRemember,
  memoryForget,
  proposalCreate,
  proposalAccept,
  proposalReject,
  proposalExpire,
  suggestionDecide,
  undoEvent,
  undoRun,
];
