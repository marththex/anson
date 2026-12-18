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
