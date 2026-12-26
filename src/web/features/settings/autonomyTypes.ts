import type { AutonomyActionType, AutonomyLevel, AutonomyMode } from '../../../shared/autonomy.js';
import type { CommandError } from '../../../shared/index.js';
import { commonProblem } from './boardCommand.js';

/** `GET /api/boards/:key/autonomy` (Owner; `api/autonomy.ts`). */
export interface AutonomyView {
  mode: AutonomyMode;
  custom: boolean;
  paused: boolean;
  matrix: Record<AutonomyActionType, AutonomyLevel>;
  budget: { runTokens: number; dayTokens: number };
  warmup: {
    done: boolean;
    /** Warm-up still changes what Anson does (it runs and `draft_story` is not Never). */
    applies: boolean;
    acceptedDrafts: number;
    medianEditRatio: number | null;
    needed: number;
    maxMedian: number;
  };
}

/** The name and the "covers" text of each action type (design 8.1), in table order. */
export const ACTION_ROWS: readonly {
  type: AutonomyActionType;
  label: string;
  covers: string;
}[] = [
  {
    type: 'draft_story',
    label: 'Draft a story',
    covers: 'Create an epic, story, bug or spike.',
  },
  { type: 'create_task', label: 'Create a task', covers: 'Create a task.' },
  {
    type: 'edit_text',
    label: 'Edit text',
    covers: 'Change a title, a description or acceptance criteria.',
  },
  {
    type: 'edit_fields',
    label: 'Edit fields',
    covers: 'Change points, priority, labels, parent or blocked reason, or unarchive.',
  },
  { type: 'assign', label: 'Assign', covers: 'Assign an unassigned item.' },
  {
    type: 'reassign_in_progress',
    label: 'Reassign work in progress',
    covers: 'Change the assignee of work that is in progress or in review.',
  },
  { type: 'move_item', label: 'Move an item', covers: 'Change the column of an item.' },
  { type: 'rank_item', label: 'Reorder', covers: 'Change the order of items.' },
  { type: 'comment', label: 'Comment', covers: 'Add a comment, or edit its own.' },
  { type: 'link_items', label: 'Link items', covers: 'Add or remove links between items.' },
  {
    type: 'plan_sprint',
    label: 'Plan a sprint',
    covers: 'Create or edit a planned sprint, and add or remove its items.',
  },
  { type: 'commit_sprint', label: 'Start a sprint', covers: 'Start (commit) a sprint.' },
  {
    type: 'change_scope_active',
    label: 'Change the scope of an active sprint',
    covers:
      'Add items, change the points of a committed item, move one to the Parking Lot or archive it, or change the dates.',
  },
  {
    type: 'complete_sprint',
    label: 'Complete a sprint',
    covers: 'Complete a sprint and carry unfinished work over.',
  },
  { type: 'archive_item', label: 'Archive', covers: 'Archive an item.' },
  {
    type: 'retro_manage',
    label: 'Manage a retro',
    covers: 'Open a retro and set its summary.',
  },
  {
    type: 'update_style_guide',
    label: 'Update the style guide',
    covers: 'Activate a ready version of the style guide.',
  },
  { type: 'pin_chart', label: 'Pin a chart', covers: 'Pin a chart (changes no board data).' },
  {
    type: 'create_report',
    label: 'Create a report',
    covers: 'Save a report (changes no board data).',
  },
  {
    type: 'remember',
    label: 'Remember or forget a note',
    covers: 'Add or forget an entry of Anson memory. Anson can never do this without asking.',
  },
];

export const LEVEL_LABELS: Record<AutonomyLevel, string> = {
  auto: 'Auto (Anson just does it)',
  ask: 'Ask first (Anson proposes)',
  never: 'Never (Anson may not)',
};

export const MODE_LABELS: Record<AutonomyMode, string> = {
  autopilot: 'Autopilot',
  supervised: 'Supervised',
};

export const MODE_HINTS: Record<AutonomyMode, string> = {
  autopilot:
    'Anson makes most changes itself. It still asks before starting a sprint, changing the scope of an active sprint, archiving, reassigning work in progress, changing the style guide, and remembering notes.',
  supervised: 'Anson proposes every change to the board and waits for a person to accept it.',
};

/** Plain words for a failed autonomy, budget or pause command. */
export function autonomyProblem(error: CommandError, fallback: string): string {
  if (error.code === 'validation_failed') {
    const fields = (error.fields ?? []).map((f) => f.message).filter((m) => m !== '');
    return fields.length > 0 ? fields.join(' ') : fallback;
  }
  if (error.code === 'invalid_state' && error.message !== '') return error.message;
  return commonProblem(error, fallback);
}

/** The autonomy query key, under the Anson reads so pause, mode and budget events refresh it. */
export const autonomyKey = (boardKey: string) => ['board', boardKey, 'anson', 'autonomy'] as const;
