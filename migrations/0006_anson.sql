-- 0006: Anson's per-board state (P3-12, design 3.2 "Anson", 3.5, 7.9, 8.3; REQ-BRD-07, REQ-CMD-11,
-- REQ-CMD-12, REQ-CHAT-02, REQ-AUTO-02): autonomy_settings, autonomy_suggestions, anson_conversations,
-- anson_runs, proposals, model_calls, anson_messages and anson_memory.
--
-- The runner runs this file in one transaction as the owner role. Default privileges give
-- anson_app SELECT and INSERT; UPDATE is granted below per column, only on the columns the command
-- layer changes. model_calls and anson_messages are append-only (trigger plus INSERT/SELECT only).
-- Nothing here grants DELETE or TRUNCATE, and nothing is seeded: boards get their autonomy rows from
-- board.create (extended in P3-13), and conversations, runs and memory are written by the app.
--
-- Every table carries board_id (not null, foreign key to boards) and every reference to another
-- board table is composite on (board_id, id), so a row can never point at another board's data.
-- Parents therefore have unique (board_id, id). The only references that leave the board are to
-- users (instance table) and model_providers (instance table).
--
-- items.last_anson_event_id and its composite foreign key to events exist since 0003, so there is
-- nothing to add for that linkage. events.run_id stays a plain column: existing command tests and
-- the pipeline already stamp events with run ids before the run writer exists, and the run row
-- becomes the owner of the id when the loop lands.
--
-- Privacy: none of these tables has a secret column. Free text lives only in the places design 3.2
-- names (summary, reason, title, message content, memory text); the retro tables are untouched.

-- ---------------------------------------------------------------------------------------------
-- autonomy_settings: the level of one action type on one board (REQ-AUTO-02). The action type is a
-- lower-case identifier; the closed list lives in src/shared/autonomy.ts so that adding a type is
-- not a schema change. updated_by is null for rows written by a preset (board.create, setMode).
-- ---------------------------------------------------------------------------------------------
create table autonomy_settings (
  board_id uuid not null references boards (id),
  action_type text not null,
  level text not null,
  updated_by uuid references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (board_id, action_type),
  constraint autonomy_settings_action_type_check check (action_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint autonomy_settings_level_check check (level in ('auto', 'ask', 'never')),
  -- Memory persists into every later prompt, so `remember` can only be ask or never (8.1). The
  -- command checks it too; this keeps a bad row out whatever writes it.
  constraint autonomy_settings_remember_check check (action_type <> 'remember' or level <> 'auto')
);

-- ---------------------------------------------------------------------------------------------
-- autonomy_suggestions: "this action type could move to auto" (8.5). Open until decided.
-- decided_at is set exactly when the status leaves 'open'. Dismissing sets status 'dismissed' and
-- snooze_until (now + 30 days, 8.5) on that row; "no snooze active" reads dismissed rows, and a
-- dismissed row is not open, so a new suggestion can be inserted once the snooze has passed.
-- ---------------------------------------------------------------------------------------------
create table autonomy_suggestions (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  action_type text not null,
  to_level text not null,
  -- {window, approved, rate}: counts and a ratio only.
  stats jsonb not null,
  status text not null default 'open',
  decided_by uuid references users (id),
  decided_at timestamptz,
  snooze_until timestamptz,
  created_at timestamptz not null default now(),
  constraint autonomy_suggestions_board_id_id_key unique (board_id, id),
  constraint autonomy_suggestions_action_type_check
    check (action_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint autonomy_suggestions_to_level_check check (to_level = 'auto'),
  constraint autonomy_suggestions_stats_check
    check (jsonb_typeof(stats) = 'object' and octet_length(stats::text) <= 4096),
  constraint autonomy_suggestions_status_check check (status in ('open', 'accepted', 'dismissed')),
  constraint autonomy_suggestions_decided_check
    check ((status = 'open') = (decided_at is null) and (decided_by is null or decided_at is not null))
);

create index autonomy_suggestions_board_status_idx on autonomy_suggestions (board_id, status);
-- 8.5 inserts a suggestion only when none is open for the action type; this makes it atomic.
create unique index autonomy_suggestions_open_key
  on autonomy_suggestions (board_id, action_type) where status = 'open';

-- ---------------------------------------------------------------------------------------------
-- anson_conversations (7.9): one per thread. user_id is null exactly for the board channel
-- (kind 'board'), which is read by every member; personal threads belong to their user.
-- touched_retro is sticky: once a run in the thread has read a retro summary it stays true.
-- ---------------------------------------------------------------------------------------------
create table anson_conversations (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  user_id uuid references users (id),
  title text not null default '',
  kind text not null,
  touched_retro boolean not null default false,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  constraint anson_conversations_board_id_id_key unique (board_id, id),
  constraint anson_conversations_title_check check (char_length(title) <= 200),
  constraint anson_conversations_kind_check check (kind in ('chat', 'wizard', 'board')),
  constraint anson_conversations_owner_check check ((kind = 'board') = (user_id is null))
);

create index anson_conversations_board_user_idx
  on anson_conversations (board_id, user_id, created_at);
-- One live board channel per board.
create unique index anson_conversations_board_channel_key
  on anson_conversations (board_id) where kind = 'board' and archived_at is null;

-- ---------------------------------------------------------------------------------------------
-- anson_runs (7.3): one row per agent run. Token counts are the sums over its model calls.
-- A run has finished_at exactly when it is no longer 'running'.
-- ---------------------------------------------------------------------------------------------
create table anson_runs (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  conversation_id uuid,
  trigger_type text not null,
  trigger_ref text not null,
  task text not null,
  tier text not null,
  status text not null default 'running',
  started_at timestamptz not null default now(),
  finished_at timestamptz,
  tokens_in int not null default 0,
  tokens_out int not null default 0,
  tokens_cached int not null default 0,
  steps int not null default 0,
  writes int not null default 0,
  touched_retro boolean not null default false,
  error_code text,
  number_check text,
  constraint anson_runs_board_id_id_key unique (board_id, id),
  constraint anson_runs_conversation_fkey
    foreign key (board_id, conversation_id) references anson_conversations (board_id, id),
  constraint anson_runs_trigger_type_check
    check (trigger_type in ('request', 'schedule', 'event', 'manual')),
  constraint anson_runs_trigger_ref_check check (char_length(trigger_ref) between 1 and 200),
  constraint anson_runs_task_check check (char_length(task) between 1 and 64),
  constraint anson_runs_tier_check check (tier in ('triage', 'writer', 'planner')),
  constraint anson_runs_status_check
    check (status in ('running', 'succeeded', 'failed', 'cancelled', 'budget_exceeded', 'paused')),
  constraint anson_runs_finished_check check ((status = 'running') = (finished_at is null)),
  constraint anson_runs_tokens_in_check check (tokens_in >= 0),
  constraint anson_runs_tokens_out_check check (tokens_out >= 0),
  constraint anson_runs_tokens_cached_check check (tokens_cached >= 0),
  constraint anson_runs_steps_check check (steps >= 0),
  constraint anson_runs_writes_check check (writes >= 0),
  constraint anson_runs_error_code_check
    check (error_code is null or error_code ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint anson_runs_number_check_check
    check (number_check is null or number_check in ('pass', 'regenerated', 'flagged'))
);

create index anson_runs_board_started_idx on anson_runs (board_id, started_at);
create index anson_runs_conversation_idx on anson_runs (conversation_id);

-- ---------------------------------------------------------------------------------------------
-- proposals (8.3): a command that Anson (or the system) wants to run and a person decides on.
-- input is the command input as proposed; edits and the final shape go to final_input. result
-- events are listed by id (an array cannot carry a foreign key; the ids come from the accept
-- transaction). batch_id groups proposals that were created together; it has no table.
-- ---------------------------------------------------------------------------------------------
create table proposals (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  proposed_by text not null,
  command_name text not null,
  input jsonb not null,
  action_types text[] not null,
  -- The action type whose level caused the ask (warm-up asks count to draft_story).
  deciding_action_type text not null,
  item_id uuid,
  base_version int,
  base_event_id bigint,
  status text not null default 'pending',
  summary text not null,
  reason text not null,
  -- [{field, from, to}] computed when the proposal is created.
  preview jsonb not null,
  trigger_type text not null,
  trigger_ref text not null,
  run_id uuid,
  batch_id uuid,
  decided_by uuid references users (id),
  decided_at timestamptz,
  -- {fields, edits, overwrite, rejectReason}
  decision jsonb,
  final_input jsonb,
  result_event_ids bigint[] not null default '{}'::bigint[],
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  constraint proposals_board_id_id_key unique (board_id, id),
  constraint proposals_item_fkey foreign key (board_id, item_id) references items (board_id, id),
  constraint proposals_run_fkey foreign key (board_id, run_id) references anson_runs (board_id, id),
  constraint proposals_base_event_fkey
    foreign key (board_id, base_event_id) references events (board_id, id),
  constraint proposals_proposed_by_check check (proposed_by in ('anson', 'system')),
  constraint proposals_command_name_check check (command_name ~ '^[A-Za-z][A-Za-z0-9_.]{0,63}$'),
  constraint proposals_input_check
    check (jsonb_typeof(input) = 'object' and octet_length(input::text) <= 262144),
  constraint proposals_action_types_check
    check (
      array_ndims(action_types) = 1
      and cardinality(action_types) between 1 and 20
      and array_position(action_types, null) is null
    ),
  constraint proposals_deciding_action_type_check
    check (deciding_action_type ~ '^[a-z][a-z0-9_]{0,63}$'),
  constraint proposals_base_version_check check (base_version is null or base_version >= 1),
  constraint proposals_status_check
    check (status in ('pending', 'accepted', 'rejected', 'superseded', 'expired')),
  constraint proposals_summary_check check (char_length(summary) between 1 and 1000),
  constraint proposals_reason_check check (char_length(reason) <= 2000),
  constraint proposals_preview_check
    check (jsonb_typeof(preview) = 'array' and octet_length(preview::text) <= 262144),
  constraint proposals_trigger_type_check
    check (trigger_type in ('request', 'schedule', 'event', 'manual')),
  constraint proposals_trigger_ref_check check (char_length(trigger_ref) between 1 and 200),
  constraint proposals_decision_check
    check (decision is null or (jsonb_typeof(decision) = 'object' and octet_length(decision::text) <= 65536)),
  constraint proposals_final_input_check
    check (
      final_input is null
      or (jsonb_typeof(final_input) = 'object' and octet_length(final_input::text) <= 262144)
    ),
  constraint proposals_result_event_ids_check
    check (
      (cardinality(result_event_ids) = 0 or array_ndims(result_event_ids) = 1)
      and cardinality(result_event_ids) <= 1000
      and array_position(result_event_ids, null) is null
    ),
  -- A pending proposal has no decision yet; an accepted or rejected one records when.
  constraint proposals_decided_check
    check (
      (status = 'pending' and decided_at is null and decided_by is null and final_input is null)
      or (status in ('accepted', 'rejected') and decided_at is not null)
      or status in ('superseded', 'expired')
    )
);

create index proposals_board_status_idx on proposals (board_id, status, created_at);
create index proposals_board_item_pending_idx on proposals (board_id, item_id) where status = 'pending';
create index proposals_board_deciding_idx
  on proposals (board_id, deciding_action_type, decided_at desc)
  where status in ('accepted', 'rejected');

-- ---------------------------------------------------------------------------------------------
-- model_calls: append-only record of every model call (the daily budget sums it). provider_id
-- points at the instance table model_providers (rows there are archived, never deleted).
-- ---------------------------------------------------------------------------------------------
create table model_calls (
  id bigint generated always as identity primary key,
  board_id uuid not null references boards (id),
  run_id uuid not null,
  tier text not null,
  provider_id uuid not null references model_providers (id),
  model text not null,
  tokens_in int not null default 0,
  tokens_out int not null default 0,
  tokens_cached int not null default 0,
  latency_ms int not null default 0,
  -- True when the provider sent no usage and the token counts are our estimate (7.7).
  usage_estimated boolean not null default false,
  status text not null,
  error_code text,
  occurred_at timestamptz not null default now(),
  constraint model_calls_run_fkey foreign key (board_id, run_id) references anson_runs (board_id, id),
  constraint model_calls_tier_check check (tier in ('triage', 'writer', 'planner')),
  constraint model_calls_model_check check (char_length(model) between 1 and 200),
  constraint model_calls_tokens_in_check check (tokens_in >= 0),
  constraint model_calls_tokens_out_check check (tokens_out >= 0),
  constraint model_calls_tokens_cached_check check (tokens_cached >= 0),
  constraint model_calls_latency_ms_check check (latency_ms >= 0),
  constraint model_calls_status_check check (status in ('ok', 'error')),
  constraint model_calls_error_code_check
    check (
      error_code is null
      or (status = 'error' and error_code ~ '^[a-z][a-z0-9_]{0,63}$')
    )
);

-- The daily budget sum reads one board's calls by time.
create index model_calls_board_occurred_idx on model_calls (board_id, occurred_at);
create index model_calls_board_run_idx on model_calls (board_id, run_id);

create trigger model_calls_forbid_update_delete
  before update or delete on model_calls
  for each row execute function forbid_update_delete();

-- ---------------------------------------------------------------------------------------------
-- anson_messages (7.9): append-only, ordered by seq inside a conversation. content is the list of
-- parts (text, tool_call, tool_result, reasoning, card, proposal ref). The composite foreign key
-- keeps a message on the board of its conversation.
-- ---------------------------------------------------------------------------------------------
create table anson_messages (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  conversation_id uuid not null,
  seq int not null,
  role text not null,
  source text not null,
  content jsonb not null,
  run_id uuid,
  number_check jsonb,
  created_at timestamptz not null default now(),
  constraint anson_messages_conversation_seq_key unique (conversation_id, seq),
  constraint anson_messages_conversation_fkey
    foreign key (board_id, conversation_id) references anson_conversations (board_id, id),
  constraint anson_messages_run_fkey foreign key (board_id, run_id) references anson_runs (board_id, id),
  constraint anson_messages_seq_check check (seq >= 0),
  constraint anson_messages_role_check check (role in ('user', 'assistant', 'tool', 'notice')),
  constraint anson_messages_source_check check (source in ('text', 'voice', 'cmdk', 'system')),
  constraint anson_messages_content_check check (jsonb_typeof(content) in ('array', 'object')),
  constraint anson_messages_number_check_check
    check (number_check is null or jsonb_typeof(number_check) = 'object')
);

create index anson_messages_board_run_idx on anson_messages (board_id, run_id) where run_id is not null;

create trigger anson_messages_forbid_update_delete
  before update or delete on anson_messages
  for each row execute function forbid_update_delete();

-- ---------------------------------------------------------------------------------------------
-- anson_memory (REQ-BRD-07): what Anson was told to remember on one board. At most 50 active rows
-- per board is enforced in the command. Forgetting sets archived_at. An entry that Anson proposed
-- was approved by a person first, so source 'anson' needs approved_by.
-- ---------------------------------------------------------------------------------------------
create table anson_memory (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  kind text not null,
  text text not null,
  source text not null,
  approved_by uuid references users (id),
  source_run_id uuid,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  version int not null default 1,
  constraint anson_memory_board_id_id_key unique (board_id, id),
  constraint anson_memory_run_fkey
    foreign key (board_id, source_run_id) references anson_runs (board_id, id),
  constraint anson_memory_kind_check check (kind in ('fact', 'preference', 'working_agreement')),
  constraint anson_memory_text_check
    check (char_length(text) <= 500 and char_length(btrim(text, E' \t\r\n')) >= 1),
  constraint anson_memory_source_check check (source in ('human', 'anson')),
  constraint anson_memory_approved_check check (source = 'human' or approved_by is not null),
  constraint anson_memory_version_check check (version >= 1)
);

create index anson_memory_board_active_idx on anson_memory (board_id) where archived_at is null;

-- ---------------------------------------------------------------------------------------------
-- Grants. SELECT and INSERT come from default privileges and are repeated for clarity. UPDATE is
-- per column: ids, board ids, keys, creators and creation times never change. model_calls and
-- anson_messages get no UPDATE at all. proposals.input never changes (final_input holds edits).
-- ---------------------------------------------------------------------------------------------
grant select, insert on autonomy_settings, autonomy_suggestions, anson_conversations, anson_runs,
  proposals, model_calls, anson_messages, anson_memory to anson_app;
revoke update on model_calls, anson_messages from anson_app;

grant update (level, updated_by, updated_at) on autonomy_settings to anson_app;

grant update (status, decided_by, decided_at, snooze_until) on autonomy_suggestions to anson_app;

grant update (title, touched_retro, archived_at) on anson_conversations to anson_app;

grant update (
  status, finished_at, tokens_in, tokens_out, tokens_cached, steps, writes, touched_retro,
  error_code, number_check
) on anson_runs to anson_app;

grant update (
  status, decided_by, decided_at, decision, final_input, result_event_ids, updated_at
) on proposals to anson_app;

grant update (archived_at, version) on anson_memory to anson_app;
