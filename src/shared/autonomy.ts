/** Autonomy action types (design 8.1) in table order. The one list shared by the audit schemas and
 * the autonomy commands, so they cannot drift. */
export const AUTONOMY_ACTION_TYPES = [
  'draft_story',
  'create_task',
  'edit_text',
  'edit_fields',
  'assign',
  'reassign_in_progress',
  'move_item',
  'rank_item',
  'comment',
  'link_items',
  'plan_sprint',
  'commit_sprint',
  'change_scope_active',
  'complete_sprint',
  'archive_item',
  'retro_manage',
  'update_style_guide',
  'pin_chart',
  'create_report',
  'remember',
] as const;

/** Board autonomy modes (design 8.1). The one list for the board schema, the commands and the audit schemas. */
export const AUTONOMY_MODES = ['autopilot', 'supervised'] as const;

export type AutonomyMode = (typeof AUTONOMY_MODES)[number];

export type AutonomyActionType = (typeof AUTONOMY_ACTION_TYPES)[number];

/** Autonomy levels (design 8.1): `auto` applies, `ask` proposes, `never` blocks Anson. */
export const AUTONOMY_LEVELS = ['auto', 'ask', 'never'] as const;

export type AutonomyLevel = (typeof AUTONOMY_LEVELS)[number];

/** The level of every action type on one board. */
export type AutonomyMatrix = Readonly<Record<AutonomyActionType, AutonomyLevel>>;

/** Action types that accept only `ask` or `never`: memory persists into every later prompt (8.1). */
export const NEVER_AUTO_ACTION_TYPES: readonly AutonomyActionType[] = ['remember'];

/** True when `level` may be stored for `actionType` (`remember` is never `auto`). */
export function isLevelAllowed(actionType: AutonomyActionType, level: AutonomyLevel): boolean {
  return level !== 'auto' || !NEVER_AUTO_ACTION_TYPES.includes(actionType);
}

/** Supervised preset (design 8.1): everything asks, except the non-board-data helpers. */
export const SUPERVISED_PRESET: AutonomyMatrix = {
  draft_story: 'ask',
  create_task: 'ask',
  edit_text: 'ask',
  edit_fields: 'ask',
  assign: 'ask',
  reassign_in_progress: 'ask',
  move_item: 'ask',
  rank_item: 'ask',
  comment: 'ask',
  link_items: 'ask',
  plan_sprint: 'ask',
  commit_sprint: 'ask',
  change_scope_active: 'ask',
  complete_sprint: 'ask',
  archive_item: 'ask',
  retro_manage: 'ask',
  update_style_guide: 'ask',
  pin_chart: 'auto',
  create_report: 'auto',
  remember: 'ask',
};

/**
 * Autopilot preset while drafting warm-up is still running (design 8.1, 8.5): `draft_story` asks
 * until warm-up is done. The ask-first set of the brief (reassign in progress, commit sprint,
 * change scope of an active sprint, archive) plus `update_style_guide` and `remember` ask always.
 */
export const AUTOPILOT_PRESET: AutonomyMatrix = {
  draft_story: 'ask',
  create_task: 'auto',
  edit_text: 'auto',
  edit_fields: 'auto',
  assign: 'auto',
  reassign_in_progress: 'ask',
  move_item: 'auto',
  rank_item: 'auto',
  comment: 'auto',
  link_items: 'auto',
  plan_sprint: 'auto',
  commit_sprint: 'ask',
  change_scope_active: 'ask',
  complete_sprint: 'auto',
  archive_item: 'ask',
  retro_manage: 'auto',
  update_style_guide: 'ask',
  pin_chart: 'auto',
  create_report: 'auto',
  remember: 'ask',
};

/**
 * The matrix a mode writes. Autopilot's `draft_story` is "ask until warm-up done, then auto": it
 * is `auto` once `warmupDone` (`board_state.drafting_warmup` is false). Supervised never changes.
 */
export function autonomyPreset(
  mode: AutonomyMode,
  options: { warmupDone: boolean },
): AutonomyMatrix {
  if (mode === 'supervised') return SUPERVISED_PRESET;
  return options.warmupDone ? { ...AUTOPILOT_PRESET, draft_story: 'auto' } : AUTOPILOT_PRESET;
}
