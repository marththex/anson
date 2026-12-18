-- 0003: items, item_links, comments, sprints, sprint_commitments, sprint_capacity and events
-- (design 3.1, 3.2, 3.4, 4.4), plus three fixes carried over from the P2-03 review.
--
-- The runner runs this file in one transaction as the owner role. Default privileges give
-- anson_app SELECT and INSERT; UPDATE is granted below per column, only on the columns the command
-- layer changes. events and sprint_commitments are append-only (trigger plus INSERT/SELECT only).
-- Nothing here grants DELETE or TRUNCATE.
--
-- CHECK bounds match src/shared/commands/items.ts, sprints.ts and common.ts (title, description,
-- criteria, points scale, priorities, labels, blocked reason, comment body, sprint name, goal,
-- notes, days off, focus factor, event reason).

-- ---------------------------------------------------------------------------------------------
-- Carry-over from the P2-03 review. 0002 stays untouched (it is checksummed once applied).
-- ---------------------------------------------------------------------------------------------

-- (1) A multi-dimensional array such as '{{1,2},{3,4}}' passed the 0002 version. CREATE OR REPLACE
-- keeps boards_working_days_check attached. An empty array has no dimensions and still fails the
-- cardinality test.
create or replace function is_iso_weekday_set(days smallint[]) returns boolean
language sql
immutable
as $$
  select days is not null
    and array_ndims(days) = 1
    and cardinality(days) between 1 and 7
    and days <@ array[1, 2, 3, 4, 5, 6, 7]::smallint[]
    and cardinality(days) = (select count(distinct d) from unnest(days) as d)
$$;

-- (2) A board invite names both a board and a role, or neither. (0001 already refuses a role
-- without a board; this closes the other half.)
alter table invites
  add constraint invites_board_pair_check check ((board_id is null) = (board_role is null));

-- (3) audit_log.board_id may stay null (instance-level actions) but now points at a real board.
alter table audit_log
  add constraint audit_log_board_id_fkey foreign key (board_id) references boards (id);

-- ---------------------------------------------------------------------------------------------
-- Helper for items.labels: at most 10 labels, each 1 to 30 characters of [A-Za-z0-9_.:-], no nulls,
-- one dimension. An empty array is fine.
-- ---------------------------------------------------------------------------------------------
create function is_label_set(labels text[]) returns boolean
language sql
immutable
as $$
  select labels is not null
    and (cardinality(labels) = 0 or array_ndims(labels) = 1)
    and cardinality(labels) <= 10
    and not exists (
      select 1 from unnest(labels) as l where l is null or l !~ '^[A-Za-z0-9_.:-]{1,30}$'
    )
$$;

-- ---------------------------------------------------------------------------------------------
-- sprints. Created before items because items point at them. Dates are calendar dates in the
-- board's time zone. start_no counts starts (undo-then-restart gets a new commitment set).
-- ---------------------------------------------------------------------------------------------
create table sprints (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  number int not null,
  name text not null,
  goal text not null default '',
  state text not null default 'planned',
  start_date date not null,
  end_date date not null,
  started_at timestamptz,
  completed_at timestamptz,
  committed_points numeric(7, 1),
  committed_item_count int,
  completed_points numeric(7, 1),
  completed_item_count int,
  notes text not null default '',
  start_no int not null default 0,
  created_at timestamptz not null default now(),
  archived_at timestamptz,
  version int not null default 1,
  constraint sprints_board_id_id_key unique (board_id, id),
  constraint sprints_board_id_number_key unique (board_id, number),
  constraint sprints_number_check check (number >= 1),
  constraint sprints_name_check check (char_length(name) between 1 and 100),
  constraint sprints_goal_check check (char_length(goal) <= 300),
  constraint sprints_state_check check (state in ('planned', 'active', 'completed')),
  constraint sprints_dates_check check (end_date >= start_date),
  constraint sprints_completed_state_check check ((state = 'completed') = (completed_at is not null)),
  constraint sprints_committed_points_check check (committed_points is null or committed_points >= 0),
  constraint sprints_committed_item_count_check
    check (committed_item_count is null or committed_item_count >= 0),
  constraint sprints_completed_points_check check (completed_points is null or completed_points >= 0),
  constraint sprints_completed_item_count_check
    check (completed_item_count is null or completed_item_count >= 0),
  constraint sprints_notes_check check (char_length(notes) <= 20000),
  -- Only a never-started sprint can go away (undo of sprint.created); it keeps its number.
  constraint sprints_archived_planned_check check (archived_at is null or state = 'planned'),
  constraint sprints_start_no_check check (start_no >= 0),
  constraint sprints_version_check check (version >= 1)
);

-- One active sprint per board.
create unique index sprints_one_active_idx on sprints (board_id) where state = 'active';
create index sprints_board_start_idx on sprints (board_id, start_date);

-- ---------------------------------------------------------------------------------------------
-- items. rank orders the backlog and the cards inside a column (design 3.4). key is the board key,
-- a dash and number, so keys are never reused (counters only go up). The command layer is the only
-- writer; the type, number, key and creator never change.
-- ---------------------------------------------------------------------------------------------
create table items (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  number int not null,
  key text not null,
  type text not null,
  title text not null,
  description text not null default '',
  criteria jsonb not null default '[]'::jsonb,
  points numeric(5, 1),
  priority text not null default 'medium',
  assignee_id uuid references users (id),
  labels text[] not null default '{}',
  sprint_id uuid,
  parent_id uuid,
  column_id uuid not null,
  rank text collate "C" not null,
  blocked_reason text,
  done_at timestamptz,
  source_retro_id uuid,
  last_anson_event_id bigint,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  archived_at timestamptz,
  version int not null default 1,
  search tsvector generated always as (
    to_tsvector('english', key || ' ' || title || ' ' || description)
  ) stored,
  constraint items_board_id_id_key unique (board_id, id),
  constraint items_board_id_number_key unique (board_id, number),
  constraint items_board_id_key_key unique (board_id, key),
  constraint items_column_fkey
    foreign key (board_id, column_id) references columns (board_id, id),
  constraint items_sprint_fkey
    foreign key (board_id, sprint_id) references sprints (board_id, id),
  constraint items_parent_fkey
    foreign key (board_id, parent_id) references items (board_id, id),
  constraint items_number_check check (number >= 1),
  constraint items_key_check check (key ~ '^[A-Z][A-Z0-9]{1,5}-[1-9][0-9]*$'),
  constraint items_key_number_check check (split_part(key, '-', 2) = number::text),
  constraint items_type_check check (type in ('epic', 'story', 'bug', 'spike', 'task')),
  constraint items_title_check check (char_length(title) between 1 and 200),
  constraint items_description_check check (char_length(description) <= 20000),
  constraint items_criteria_check
    check (jsonb_typeof(criteria) = 'array' and jsonb_array_length(criteria) <= 30),
  constraint items_points_check
    check (points is null or points in (0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40)),
  constraint items_priority_check
    check (priority in ('lowest', 'low', 'medium', 'high', 'highest')),
  constraint items_labels_check check (is_label_set(labels)),
  constraint items_parent_not_self_check check (parent_id is null or parent_id <> id),
  constraint items_rank_check check (rank ~ '^[0-9A-Za-z]*[1-9A-Za-z]$'),
  -- Stored trimmed (the command trims before it validates), 1 to 500 characters.
  constraint items_blocked_reason_check
    check (
      blocked_reason is null
      or (
        char_length(blocked_reason) between 1 and 500
        and blocked_reason = btrim(blocked_reason, E' \t\r\n')
      )
    ),
  constraint items_version_check check (version >= 1)
);

create index items_search_idx on items using gin (search);
create index items_board_key_lower_idx on items (board_id, lower(key) text_pattern_ops);
create index items_board_scope_idx on items (board_id, sprint_id, column_id, rank, id);
create index items_board_backlog_idx on items (board_id, rank, id) where archived_at is null;
create index items_board_parent_idx on items (board_id, parent_id);
create index items_board_assignee_idx on items (board_id, assignee_id);

-- ---------------------------------------------------------------------------------------------
-- events: append-only history of every change (design 3.2, 4.4). The id is commit-ordered because
-- the command layer takes the per-board lock first. item_id and sprint_id are composite foreign
-- keys, so an event never points at another board's item. entity_id is the generic target (a
-- comment, column, member, ...) and has no foreign key. run_id has none either: anson_runs
-- arrives in a later migration. undo_of names the event this one reverses; whether an event was
-- already undone is the command's check (one command can write several events for one undo).
-- ---------------------------------------------------------------------------------------------
create table events (
  id bigint generated always as identity primary key,
  board_id uuid not null references boards (id),
  occurred_at timestamptz not null default now(),
  entity_type text not null,
  entity_id uuid,
  item_id uuid,
  sprint_id uuid,
  entity_version int,
  type text not null,
  actor_type text not null,
  actor_id uuid references users (id),
  approved_by uuid references users (id),
  trigger_type text,
  trigger_ref text,
  reason text,
  run_id uuid,
  command_id uuid not null,
  undo_of bigint,
  undoable boolean not null,
  payload jsonb not null,
  constraint events_board_id_id_key unique (board_id, id),
  constraint events_item_fkey foreign key (board_id, item_id) references items (board_id, id),
  constraint events_sprint_fkey foreign key (board_id, sprint_id) references sprints (board_id, id),
  constraint events_undo_of_fkey foreign key (board_id, undo_of) references events (board_id, id),
  constraint events_entity_type_check
    check (
      entity_type in (
        'item', 'sprint', 'comment', 'board', 'column', 'member', 'proposal', 'retro', 'chart',
        'report', 'style_guide', 'memory', 'notice', 'budget'
      )
    ),
  constraint events_entity_version_check check (entity_version is null or entity_version >= 1),
  constraint events_type_check check (char_length(type) between 1 and 64),
  constraint events_actor_type_check check (actor_type in ('user', 'anson', 'system')),
  constraint events_actor_id_check check (actor_type = 'system' or actor_id is not null),
  constraint events_trigger_type_check
    check (trigger_type is null or trigger_type in ('request', 'schedule', 'event', 'manual')),
  constraint events_reason_check check (reason is null or char_length(reason) <= 200),
  constraint events_payload_check check (jsonb_typeof(payload) = 'object')
);

create index events_board_item_idx on events (board_id, item_id, id);
create index events_board_type_idx on events (board_id, type, id);
create index events_run_idx on events (run_id) where run_id is not null;
create index events_command_idx on events (command_id);
create index events_board_occurred_idx on events (board_id, occurred_at);
create index events_board_undo_of_idx on events (board_id, undo_of) where undo_of is not null;

-- items.last_anson_event_id points at the event (same board). Added now that events exists; a
-- null id is not checked (MATCH SIMPLE).
alter table items
  add constraint items_last_anson_event_fkey
    foreign key (board_id, last_anson_event_id) references events (board_id, id);

create trigger events_forbid_update_delete
  before update or delete on events
  for each row execute function forbid_update_delete();

-- ---------------------------------------------------------------------------------------------
-- item_links: a removed link keeps its row (removed_at). The partial unique index lets the same
-- pair be linked again after an unlink.
-- ---------------------------------------------------------------------------------------------
create table item_links (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  from_item_id uuid not null,
  to_item_id uuid not null,
  type text not null,
  created_by uuid not null references users (id),
  created_at timestamptz not null default now(),
  removed_at timestamptz,
  constraint item_links_board_id_id_key unique (board_id, id),
  constraint item_links_from_fkey
    foreign key (board_id, from_item_id) references items (board_id, id),
  constraint item_links_to_fkey foreign key (board_id, to_item_id) references items (board_id, id),
  constraint item_links_type_check check (type in ('blocks', 'relates', 'duplicates')),
  constraint item_links_not_self_check check (from_item_id <> to_item_id)
);

create unique index item_links_active_key
  on item_links (board_id, from_item_id, to_item_id, type) where removed_at is null;
create index item_links_board_to_idx on item_links (board_id, to_item_id);

-- ---------------------------------------------------------------------------------------------
-- comments: edits keep the earlier text in the event payload; archiving sets archived_at.
-- ---------------------------------------------------------------------------------------------
create table comments (
  id uuid primary key default gen_random_uuid(),
  board_id uuid not null references boards (id),
  item_id uuid not null,
  author_id uuid not null references users (id),
  body text not null,
  created_at timestamptz not null default now(),
  edited_at timestamptz,
  archived_at timestamptz,
  version int not null default 1,
  constraint comments_board_id_id_key unique (board_id, id),
  constraint comments_item_fkey foreign key (board_id, item_id) references items (board_id, id),
  constraint comments_body_check check (char_length(body) between 1 and 5000),
  constraint comments_version_check check (version >= 1)
);

create index comments_board_item_idx on comments (board_id, item_id, created_at);

-- ---------------------------------------------------------------------------------------------
-- sprint_commitments: append-only. One row per item at each start; metrics read only the rows of
-- the sprint's current start_no. points is the item's points at that moment.
-- ---------------------------------------------------------------------------------------------
create table sprint_commitments (
  board_id uuid not null references boards (id),
  sprint_id uuid not null,
  start_no int not null,
  item_id uuid not null,
  points numeric(5, 1),
  created_at timestamptz not null default now(),
  primary key (sprint_id, start_no, item_id),
  constraint sprint_commitments_sprint_fkey
    foreign key (board_id, sprint_id) references sprints (board_id, id),
  constraint sprint_commitments_item_fkey
    foreign key (board_id, item_id) references items (board_id, id),
  constraint sprint_commitments_start_no_check check (start_no >= 0),
  constraint sprint_commitments_points_check
    check (points is null or points in (0, 0.5, 1, 2, 3, 5, 8, 13, 21, 40))
);

create index sprint_commitments_board_item_idx on sprint_commitments (board_id, item_id);

create trigger sprint_commitments_forbid_update_delete
  before update or delete on sprint_commitments
  for each row execute function forbid_update_delete();

-- ---------------------------------------------------------------------------------------------
-- sprint_capacity: one row per person per sprint. days_off in half days, focus factor 0.1 to 1.
-- ---------------------------------------------------------------------------------------------
create table sprint_capacity (
  board_id uuid not null references boards (id),
  sprint_id uuid not null,
  user_id uuid not null references users (id),
  days_off numeric(4, 1) not null default 0,
  focus_factor numeric(3, 2) not null default 0.80,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (sprint_id, user_id),
  constraint sprint_capacity_sprint_fkey
    foreign key (board_id, sprint_id) references sprints (board_id, id),
  constraint sprint_capacity_days_off_check
    check (days_off between 0 and 31 and days_off * 2 = trunc(days_off * 2)),
  constraint sprint_capacity_focus_factor_check check (focus_factor between 0.1 and 1)
);

-- ---------------------------------------------------------------------------------------------
-- Grants. SELECT and INSERT come from default privileges and are repeated for clarity. UPDATE is
-- per column: ids, board ids, numbers, keys, types, creators and creation times never change.
-- events and sprint_commitments get no UPDATE at all.
-- ---------------------------------------------------------------------------------------------
grant select, insert on sprints, items, events, item_links, comments, sprint_commitments,
  sprint_capacity to anson_app;
revoke update on events, sprint_commitments from anson_app;

grant update (
  name, goal, state, start_date, end_date, started_at, completed_at, committed_points,
  committed_item_count, completed_points, completed_item_count, notes, start_no, archived_at,
  version
) on sprints to anson_app;

-- rank is here for item.move, item.rank and rank.rebalance; sprint_id for item.setSprint and the
-- carry-over of sprint.complete; done_at for entering and leaving a Done column.
grant update (
  title, description, criteria, points, priority, assignee_id, labels, sprint_id, parent_id,
  column_id, rank, blocked_reason, done_at, last_anson_event_id, updated_at, archived_at, version
) on items to anson_app;

grant update (removed_at) on item_links to anson_app;

grant update (body, edited_at, archived_at, version) on comments to anson_app;

grant update (days_off, focus_factor, updated_at) on sprint_capacity to anson_app;
